# Connect a message source

Follow one Feishu document and trace a change from the document to a goal. Use a document you own for the first trial.

## Connect the account

1. Open the connector settings and choose Feishu. On first connection the desktop prepares the required CLI.
2. Follow the instructions to create the Feishu app, return to the connector and complete authorization. Select the account that can read your test document. A workspace administrator may need to approve a permission.
3. Open the document-following section and choose **Follow a document**. Paste a Docx, Wiki or folder link. For a first test, use one Docx file.

![The Following list contains Friday release checklist and the Follow a document action.](../assets/sources/example.png)

_A document in Following is in the collection scope. The initial read establishes its baseline._

## Make a change you can recognize

After the first sync, add a distinct line to the document, for example “Installer checksum verified for Friday.” Wait for a later collection and inspect the incoming event in activity. Check both its source and the changed content. Following the document before making the edit makes the two states distinguishable.

## Check whether the change advances a goal

Receiving a source event and deciding to act on it are separate steps. Event decisions are disabled by default in hi harness. To try automatic follow-up, configure and enable the decision service, keep **Friday release** active, then make a new relevant edit. Check the goal conversation and published updates. An unrelated change can be received without a goal update. See [A goal did not react](../troubleshooting/no-event.md).

To use Gemini, select **Use a dedicated model** under **Event handling** in Settings or during setup. Choose **Gemini Decisions** and enter a [Gemini API key](https://aistudio.google.com/apikey). This key is separate from the one used for chat. Keep the default model and endpoint unless you use a trusted proxy. **Test connection** sends a sample and uses a small amount of API quota. After you save, the service can send event context to that endpoint for routing and memory decisions.

## Stop following

Remove a single document to narrow collection. Disconnect the connector to stop collection for this assistant. To remove the account authorization as well, use the separate revoke action. Other assistants sharing that authorization may need to reconnect.

## Find information and follow up in Feishu

Each sync checks for new messages across chats before looking for replies to older group messages. If a busy group has a backlog, hi harness reads it in batches so messages from other chats can still appear in Events. Sync resumes where it left off, even after a restart.

For example, someone might reply today to a message sent before you connected Feishu. In a large group, it can take several syncs for that reply to appear in Events.

After connecting, ask your assistant to find the project chat, check the latest release date and read a linked document. You can give it a Docx or Wiki document link without following the document first.

Open **Tool permissions** in the Feishu connection details. Enable document search, message sending, mail reading and sync, or email sending separately. If prompted, authorize the same work account in Feishu. Mail requires an active Feishu mailbox. New arrivals appear in Events from the time you enable sync. Search by keyword for older mail.

Specify the recipient and content when asking the assistant to send a message or email. If delivery is uncertain, check the conversation or Sent folder before trying again. Turning off a switch affects only the current assistant.
