# Memory and history

When you return to a release, the right place to look depends on what you want to recover.

| What you remember               | Where to look                            | Example                        |
| ------------------------------- | ---------------------------------------- | ------------------------------ |
| Something you said              | The conversation where you said it       | “Use the Friday build record.” |
| A result the assistant recorded | The goal’s Activity or the Updates panel | “One release check remains.”   |
| A reusable fact or preference   | The memory library                       | “List remaining checks first.” |

## Find a saved preference

Open **Memory**, choose **Memory library**, and search for a distinctive part of the title. In this example, find **Friday release updates**. Open the entry and check its text, type and scope before assuming it applies to another goal.

![The memory library shows a Friday release updates preference about listing remaining checks first.](../assets/memory/example.png)

_The entry describes how to present future updates. The release’s current checklist lives in its goal._

## Set a reply language

A new assistant starts with an `AGENT.md` persona in the app display language, with English as the fallback. Later edits follow your communication habits. For example, with an English interface, say “Please use Simplified Chinese from now on” to get Chinese replies and newly generated Tasks. Changing the display language preserves your existing persona.

## Change a memory from chat

With Memory enabled, you can ask the assistant in main chat or a side chat to save, correct, or forget an entry in its local memory library. For example, say “Remember that my release updates should start with open checks.” Later, say “Change my release update preference to list blockers first” or “Forget my release update preference.” If several saved entries match, specify which one you mean.

Open **Memory → Memory library** to see the result. Forgetting a saved entry removes it from the library and recall.

## When new information answers an earlier question

With local Memory and event processing enabled, a new message from a connected source can help Main answer an earlier question or suggest a next step for a meeting decision. For example, if your interview plan was waiting for an interpreter, a confirmed time slot can make a shorter pilot possible. You do not need a new Goal.

You can also tell Main how you check a recurring report. For example, “For Harbor bids, always include required first-year fees.” If a new Harbor quote reverses which supplier costs less, Main can privately show the comparison. A routine result or a quote with missing figures should stay quiet.

Main checks a limited set of direct questions, saved checks and confirmed event notes from the last two weeks. Matching context may go to the configured model for routing and a private reply. A shared topic alone is insufficient. The usual notification review still applies. This feature does not poll for news, book a slot, create a document or post to a group.

## See which memories were recalled

When Main chat adds memories to a reply's context, **Memories in context** appears below the reply with the entry count. Expand it to see titles and excerpts. **Local memory** comes from the connected Runtime's memory store. **Remote memory** comes from a connected memory backend.

An arrow marks entries you can open in the memory library. If a detail fails to load, select **Retry** in the dialog to reload it.

## Get suggestions from recent memories

With Memory enabled, **Ideas → Suggested for you** can show up to two follow-ups based on memories that changed in the past seven days. If fewer than three eligible memories are available, the app skips generation and can check again on a later refresh that day, after at least a minute. If generation fails or returns no suggestions, the app does not try the model again that day.

## Review what is stored

Open an entry to inspect details and available sources. Use the conversation history when you need the original exchange. A model reply does not by itself establish that a new memory entry was saved. For sensitive material, also check which model provider is selected: locally stored records and content sent to a provider are separate concerns.
