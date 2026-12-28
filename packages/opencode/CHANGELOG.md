# Jolli Code CLI changelog

<!-- Each release adds a `## MAJOR.MINOR.PATCH` section at the top. The release workflow publishes the top section's version, with that section as the release notes. -->

## 0.0.6

- **Jolli models only.** The CLI now reaches models only through your school's Jolli account, as the desktop app does. API keys in environment variables, `jollicode.json` and `jollicode auth login` are no longer used. `auth login` signs you in to Jolli only. Logins you added with `jollicode auth login <url>` no longer apply. If you used the CLI with your own key for projects outside your courses, that no longer works.
- **Choose a course for `jollicode run` and `--mini`.** Pass `--course` (the course's id or code) and, if you like, `--assistant`; otherwise the course's default assistant is used. Without a course a new session is not started. `--continue` and `--session` keep the course of the session they resume, and `/new` starts the next session in that course too. Sessions started with your own key have no course, so they can no longer be continued; start a new one with `--course`. When the assistant speaks first, its opening message is shown before your prompt is sent.
- **Not yet with a course: `acp`, `github` and `pr`.** These commands, and clients of `jollicode serve` that do not choose a course, cannot start a session until they can choose one. If you use Jolli Code in an editor through ACP, it stops working with this release.
- **Task due dates.** When your teacher gives a task its own due date, `/assignment`, the task's chat and the hand-in approval show it. A task without one is due with the assignment. A task you didn't hand in before it closed says "Closed · Not submitted".
- **Several chats for one task.** When your teacher lets a task take several chats, ask the assistant to hand in each chat as you go, then to submit the task when you're done. `/assignment` shows how many chats are handed in, and New chat starts another. You approve each hand-in and the submit separately. Turning in the assignment also submits such a task with the chats you handed in, unless it asks for a reflection: submit that one from its own chat first.
- **Every chat for one task.** When your teacher sets a task to take every chat, submitting it hands in every chat you started from it, whether or not you handed it in early, and at group work every member's. `/assignment` says so before you start, and the approval lists each chat that goes in.
- **Group work, turned in when everyone is ready.** Where your school turns this on, a group's assignment is turned in once every member says they're ready. Turn in assignment then says that you are, and shows who isn't yet. If you're the last one, it turns the assignment in. You can take it back on the web until then.
- **Searches that find nothing say so.** Searching your assignments, tasks, courses or assistants for something that isn't there now says "No results found", not that Jolli couldn't be reached or that you have none.

## 0.0.5

- **Signed Windows binaries.** The Windows builds of the CLI are signed by Jolli, Inc., so Windows can verify where they came from.

## 0.0.4

- **Your assignment work in sources.** When an answer draws on your assignment work, such as what you handed in, your reflections or your teacher's feedback, it is listed under the answer alongside the course materials.
- **Course tools match your access.** The course tools the assistant can use are the ones your account is allowed, checked at the start of each turn and again when you switch accounts.
- Bug fixes.

## 0.0.3

- **Assignments.** Run `/assignment` to see your course's TODO assignments and their due dates. Open one to start or continue each task in its own chat, and turn the assignment in once every task is handed in. Tasks you do on the web are listed too.
- **Hand in from the chat.** In a task's chat, ask the assistant to hand in your work. It shows you exactly what it will hand in, and nothing is handed in until you approve.
- **Assignments link.** When you ask about assignments the assistant can't look up, the answer links to your course's assignments page. A course material that belongs to an assignment links to it.
- **Assistants that open the conversation.** When a course assistant is set to speak first, clear the prompt and press Enter, and the assistant writes the opening message.
- **Closed assistants.** When your teacher closes an assistant, Jolli Code tells you so instead of failing, and the course picker shows when no assistant is open right now.
- **Course skills.** A course assistant's skills show up as `/course:<name>` commands and in the skill list. The assistant loads one only when it needs it.
- **Sources under answers.** When your course shows citations, the course materials and web pages an answer draws on are listed under it.
- **OpenRouter models.** Models your course provides through OpenRouter now work, and are no longer listed under Anthropic.
- **Course tools reconnect** on their own after a dropped connection.
- **Third-party licenses.** Run `jollicode licenses` to see the license notices for the third-party code the CLI bundles. The notices also ship in the release archives and the npm package.
- **MCP servers.** Local MCP servers can return results up to 32 MB, such as screenshots. A client ID and secret set in your config are no longer copied into `mcp-auth.json`.
- **Contact support from the crash screen.** If the terminal UI crashes, copy the crash report (version, OS, terminal, error message and stack trace) and email it to support@jolli.ai. The crash screen tells you when copying fails.
- Bug fixes.

## 0.0.1

The first release of the Jolli Code CLI, an AI coding assistant for your courses.

- **Sign in with your Jolli account.** Run `/login` once. The CLI, the terminal UI and the desktop app share the same sign-in.
- **Chat inside a course.** Pick a course and one of its assistants, and choose from the models your course provides. The course and model stay fixed once a chat starts, and the composer shows which course and assistant you are using.
- **Course materials at hand.** The assistant can search and read your course's materials and the files you attached.
- **Keeps going when a model is unavailable.** Jolli Code moves your chat to a backup model, and asks you first when needed.
- **Project settings** live in `jollicode.json` and the `.jollicode/` folder.
- Install with `npm install -g @jolli.ai/jollicode`.
