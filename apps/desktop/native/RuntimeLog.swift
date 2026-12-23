import Darwin
import Foundation

// Owns the shared stdout/stderr pipe for one supervisor. Disk writes stay off the UI thread.
final class RuntimeLog: @unchecked Sendable {
    let output = Pipe()
    private let queue = DispatchQueue(label: "dev.hh.runtime-log", qos: .utility)
    private let finished = DispatchGroup()
    private let source: DispatchSourceRead
    private let files: RuntimeLogFiles
    private var reportedWriteError = false

    init(directory: URL, limit: UInt64 = 100 * 1024 * 1024) throws {
        files = try RuntimeLogFiles(directory: directory, limit: limit)
        let reader = output.fileHandleForReading
        let descriptor = reader.fileDescriptor
        guard fcntl(descriptor, F_SETFL, O_NONBLOCK) != -1 else { throw runtimeLogError() }
        source = DispatchSource.makeReadSource(fileDescriptor: descriptor, queue: queue)
        let finished = self.finished
        let files = self.files
        finished.enter()
        source.setCancelHandler {
            files.close()
            try? reader.close()
            finished.leave()
        }
        source.setEventHandler { [weak self] in self?.drain() }
        source.activate()
    }

    // 原生连接诊断与子进程共用轮转和文件锁，服务停止后也可写入已有日志。
    static func appendToExisting(_ data: Data, directory: URL) throws {
        guard FileManager.default.fileExists(atPath: directory.appendingPathComponent("runtime.log").path) else { return }
        let files = try RuntimeLogFiles(directory: directory)
        defer { files.close() }
        try files.append(data)
    }

    static func isArchiveName(_ name: String) -> Bool {
        name.hasPrefix("runtime.log.") && name.utf8.count == 24
            && name.utf8.suffix(12).allSatisfy { (48...57).contains($0) }
    }

    static func cleanableArchives(in directory: URL) throws -> [DesktopStorageFile] {
        let archives = try archiveNames(in: directory).compactMap {
            try DesktopStorageFile.regularFile(directory.appendingPathComponent($0))
        }
        return Array(archives.dropLast())
    }

    static func cleanArchives(in directory: URL, confirmed: [DesktopStorageFile]) throws -> DesktopStorageCleanup {
        // Skip clearing if the log writer holds the lock. No active file is opened here.
        let lock = try openRuntimeLog(directory.appendingPathComponent(".runtime-log.lock"), O_RDWR)
        guard flock(lock.fileDescriptor, LOCK_EX | LOCK_NB) == 0 else { throw runtimeLogError() }
        defer { _ = flock(lock.fileDescriptor, LOCK_UN) }
        return try DesktopStorageCleanup.remove(confirmed, eligible: cleanableArchives(in: directory))
    }

    fileprivate static func archiveNames(in directory: URL) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: directory.path).filter(isArchiveName).sorted()
    }

    func finish() async {
        // Process closes this end on launch. Close it here as well if launch failed.
        try? output.fileHandleForWriting.close()
        await withCheckedContinuation { continuation in
            queue.async {
                self.drain()
                self.source.cancel()
            }
            finished.notify(queue: queue) { continuation.resume() }
        }
    }

    private func drain() {
        guard !source.isCancelled else { return }
        var buffer = [UInt8](repeating: 0, count: 64 * 1024)
        // Bound work per wakeup. At shutdown the owned process group has already exited.
        for _ in 0..<16 {
            let count = Darwin.read(output.fileHandleForReading.fileDescriptor, &buffer, buffer.count)
            if count == 0 { source.cancel(); return }
            if count < 0 {
                if errno == EINTR { continue }
                if errno != EAGAIN {
                    NSLog("hi harness runtime log pipe read failed: %@", runtimeLogError().localizedDescription)
                    source.cancel()
                }
                return
            }
            do {
                try files.append(Data(buffer.prefix(count)))
                reportedWriteError = false
            } catch {
                // Keep draining on disk failure so logging cannot break the running service.
                if !reportedWriteError {
                    NSLog("hi harness runtime log write failed: %@", error.localizedDescription)
                    reportedWriteError = true
                }
            }
        }
    }
}

private final class RuntimeLogFiles {
    private static let archiveCount = 19
    private let limit: UInt64
    private let directory: URL
    private let active: URL
    private let lock: FileHandle
    private let fs = FileManager.default
    private var activeFile: FileHandle?

    init(directory: URL, limit: UInt64 = 100 * 1024 * 1024) throws {
        self.limit = limit
        self.directory = directory
        active = directory.appendingPathComponent("runtime.log")
        lock = try openRuntimeLog(directory.appendingPathComponent(".runtime-log.lock"), O_CREAT | O_RDWR)
        try withLock { try trimLegacyLog() }
    }

    deinit {
        closeActive()
    }

    func close() {
        closeActive()
    }

    func append(_ data: Data) throws {
        try withLock {
            var offset = data.startIndex
            while offset < data.endIndex {
                let (file, size) = try openActiveIfNeeded()
                if size >= limit {
                    closeActive()
                    try rotate()
                    continue
                }
                let end = min(offset + Int(limit - size), data.endIndex)
                do {
                    try file.write(contentsOf: data[offset..<end])
                } catch {
                    closeActive()
                    throw error
                }
                offset = end
            }
        }
    }

    private func openActiveIfNeeded() throws -> (FileHandle, UInt64) {
        if let file = activeFile {
            var fdStat = stat()
            var pathStat = stat()
            if fstat(file.fileDescriptor, &fdStat) == 0,
               lstat(active.path, &pathStat) == 0,
               fdStat.st_dev == pathStat.st_dev,
               fdStat.st_ino == pathStat.st_ino {
                return (file, UInt64(max(0, fdStat.st_size)))
            }
            closeActive()
        }
        let file = try openRuntimeLog(active, O_CREAT | O_WRONLY | O_APPEND)
        var fdStat = stat()
        guard fstat(file.fileDescriptor, &fdStat) == 0 else {
            let error = runtimeLogError()
            try? file.close()
            throw error
        }
        activeFile = file
        return (file, UInt64(max(0, fdStat.st_size)))
    }

    private func closeActive() {
        if let file = activeFile {
            try? file.close()
            activeFile = nil
        }
    }

    private func rotate() throws {
        // Fixed-width sequence numbers keep archive names stable and ordered for diagnostic readers.
        let archives = try RuntimeLog.archiveNames(in: directory)
        let sequence = archives.last.flatMap { UInt64($0.suffix(12)) } ?? 0
        let name = String(format: "runtime.log.%012llu", sequence + 1)
        for expired in archives.dropLast(Self.archiveCount - 1) {
            guard unlink(directory.appendingPathComponent(expired).path) == 0 else { throw runtimeLogError() }
        }
        try fs.moveItem(at: active, to: directory.appendingPathComponent(name))
    }

    private func trimLegacyLog() throws {
        let staging = directory.appendingPathComponent(".runtime-log-trim")
        defer { _ = unlink(staging.path) }
        let old = try openRuntimeLog(active, O_CREAT | O_RDWR)
        defer { try? old.close() }
        let size = try old.seekToEnd()
        guard size > limit else { return }
        try old.seek(toOffset: size - limit)

        let tail = try openRuntimeLog(staging, O_CREAT | O_TRUNC | O_WRONLY)
        do {
            defer { try? tail.close() }
            var remaining = Int(limit)
            while remaining > 0 {
                guard let bytes = try old.read(upToCount: min(remaining, 1024 * 1024)), !bytes.isEmpty else {
                    throw CocoaError(.fileReadUnknown)
                }
                try tail.write(contentsOf: bytes)
                remaining -= bytes.count
            }
            try tail.synchronize()
        }
        // Publish only after the tail is complete. A failed copy leaves the original intact.
        guard rename(staging.path, active.path) == 0 else { throw runtimeLogError() }
    }

    private func withLock<T>(_ action: () throws -> T) throws -> T {
        while flock(lock.fileDescriptor, LOCK_EX) == -1 {
            if errno != EINTR { throw runtimeLogError() }
        }
        defer { _ = flock(lock.fileDescriptor, LOCK_UN) }
        return try action()
    }
}

private func openRuntimeLog(_ url: URL, _ flags: Int32) throws -> FileHandle {
    let fd = open(url.path, flags | O_CLOEXEC | O_NOFOLLOW, mode_t(0o600))
    guard fd != -1 else { throw runtimeLogError() }
    return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
}

private func runtimeLogError() -> POSIXError {
    POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
}
