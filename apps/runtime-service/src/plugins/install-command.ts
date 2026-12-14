import {
  PluginPermissionError,
  ApplicationError,
  pluginInstallOptions,
  pluginUninstallCommand,
  pluginUpdateCommand,
  type PluginUpdateResult,
  type RequestContext,
} from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import type { PluginHost } from '@hi-harness/plugin-sdk';

function updateReceipt(results: PluginUpdateResult[], zh: boolean) {
  if (!results.length)
    return zh
      ? '当前助手没有已安装的 npm 插件。'
      : 'This assistant has no installed npm extensions.';
  return results
    .map(({ name, currentVersion, latestVersion, status, error, requiredPermissions }) => {
      const label = name + '@' + currentVersion;
      if (status === 'failed') {
        if (error === 'approval_required')
          return (
            (zh ? '新增权限，请核对后执行 ' : 'Review new permissions before running ') +
            'hh update ' +
            name +
            ' --allow=' +
            requiredPermissions!.join(',')
          );
        if (error === 'restore_failed')
          return zh
            ? label + ' 更新失败，旧版恢复也失败，请检查连接。'
            : 'Could not restore ' + label + ' after the update failed.';
        if (error === 'check_failed')
          return zh ? label + ' 检查更新失败。' : 'Could not check ' + label + ' for updates.';
        return zh
          ? label + ' 更新失败，已保留原版本。'
          : 'Could not update ' + label + '. The installed version was kept.';
      }
      if (status === 'current') return zh ? label + ' 无需更新。' : label + ' is up to date.';
      const versions = label + ' → ' + latestVersion;
      if (status === 'available') return (zh ? '有可用更新 ' : 'Update available for ') + versions;
      return (zh ? '已更新 ' : 'Updated ') + versions;
    })
    .join('\n');
}

export async function runPluginCommandFromChat(
  context: RequestContext,
  input: { conversationId: string; clientMessageId: string; text: string },
  action: 'install' | 'update' | 'uninstall',
  conversations: ConversationService,
  plugins: PluginHost,
  language: 'en' | 'zh-CN',
) {
  const install = action === 'install' ? pluginInstallOptions(input.text) : undefined;
  const spec = install?.spec;
  const update = action === 'update' ? pluginUpdateCommand(input.text) : undefined;
  const uninstall = action === 'uninstall' ? pluginUninstallCommand(input.text) : undefined;
  if (
    (!spec && !update && !uninstall) ||
    (await conversations.main(context)).conversationId !== input.conversationId
  )
    throw new ApplicationError('invalid_request', 'Expected a plugin command in main chat');
  // Record the command with the ordinary client id, without starting or steering a model turn.
  const receipt = await conversations.deliver(context, { ...input, wake: 'next', steer: false });
  if (receipt.duplicate) return;
  const zh = language === 'zh-CN';
  let text;
  try {
    if (update) {
      text = updateReceipt(await plugins.update(context, update), zh);
    } else if (uninstall) {
      const removed = await plugins.uninstall(context, uninstall.target);
      const label = removed.name + '@' + removed.version + ' (' + removed.pluginId + ')';
      text = zh ? '已卸载 ' + label + '。' : 'Uninstalled ' + label + '.';
    } else {
      const installed = await plugins.install(context, spec!, install?.allow);
      const label = installed.name + '@' + installed.version + ' (' + installed.pluginId + ')';
      const channel = plugins
        .catalog(context)
        .some(({ manifest }) => manifest.id === installed.pluginId && manifest.kind === 'channel');
      text = zh
        ? '已安装并启用 ' +
          label +
          (channel ? '。请前往「设置 → 连接器」查看或添加连接。' : '，现在就可以使用。')
        : 'Installed and enabled ' +
          label +
          (channel
            ? '. Open Settings → Connections to review or add a connection.'
            : '. It is ready to use.');
    }
  } catch (error) {
    const code = error instanceof ApplicationError ? error.code : 'unavailable';
    text = update
      ? zh
        ? '插件更新请求失败（' + code + '）。'
        : 'Plugin update request failed (' + code + ').'
      : uninstall
        ? error instanceof ApplicationError && error.code === 'forbidden'
          ? zh
            ? '系统内置插件无法卸载。'
            : 'Built-in system plugins cannot be uninstalled.'
          : zh
            ? '插件 ' + uninstall.target + ' 卸载失败（' + code + '）。'
            : 'Could not uninstall ' + uninstall.target + ' (' + code + ').'
        : zh
          ? '插件 ' + spec + ' 安装失败（' + code + '）。'
          : 'Could not install ' + spec + ' (' + code + ').';
    if (spec && error instanceof PluginPermissionError) {
      text =
        (zh ? '请核对权限后执行 ' : 'Review permissions before running ') +
        'hh install ' +
        spec +
        ' --allow=' +
        error.permissions.join(',');
    }
  }
  await conversations.appendExternalMessage(context, {
    conversationId: input.conversationId,
    messageKey: action + '-' + receipt.message.messageId,
    text,
    sourceRef: 'plugin-' + action + ':' + receipt.message.messageId,
  });
}
