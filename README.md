# Local Note Search

Local Note Search is an Obsidian plugin that finds notes by what they mean, not only by the words in them. It runs on models in your own [Ollama](https://ollama.com), so your notes are not sent to a cloud service.

A normal search needs the exact word. This one does not. For example, a search for "insects destroying my vegetables" finds the section about hornworms in a note called "Tomato Garden", even though none of those four words are in that note. The plugin can also answer questions from your notes and show which notes are related to the one you have open.

This README covers what the plugin does, what it needs, how to set it up, and what it sends over the network.

![The search panel on the right, listing the sections closest in meaning to the search](docs/search.png)

## What it does

- **Search by meaning.** Type a few words or a whole question. The results are the sections of your notes that are closest in meaning, with the best one first.
- **Exact words in quotes.** Put a word or a phrase in quotes and only sections that contain it are listed. For example, `oil "0W-20"` lists the sections that have 0W-20 in them, still ordered by meaning.
- **Ask your notes.** Press Ask and a chat model writes an answer from the best-matching sections. Each fact has a numbered link back to the section it came from.
- **Follow-up questions.** A box under the answer keeps the conversation going.
- **Related notes.** When the search box is empty, the panel lists the notes closest in meaning to the note you have open.
- **Phone and tablet.** The plugin also runs in Obsidian on a phone, as long as the phone can reach your Ollama.

The whole plugin is one readable JavaScript file. It has no dependencies and no build step, and it loads nothing from the internet.

## What you need

- Obsidian 1.15 or newer.
- [Ollama](https://ollama.com) running on a computer you control.
- An embedding model in Ollama. This is the model that turns text into numbers for the search. The default is `embeddinggemma`, a 622 MB download:

  ```
  ollama pull embeddinggemma
  ```

- A chat model in Ollama, but only if you want to use Ask. Any chat model you have installed can be picked in the settings.

## Setup

1. Install the plugin. In Obsidian, go to **Settings → Community plugins → Browse**, search for "Local Note Search", then install and enable it.
2. Open the plugin's settings and press **Test**. If Ollama runs on the same computer, the default address `http://127.0.0.1:11434` is already right.
3. Run the command **Local Note Search: Open search**. This puts the panel in the right sidebar.
4. Press **Build index**. Every note is cut into sections and each section is sent to the embedding model once. This takes a while on a large vault. However, it only has to be done once. After that, only notes that change are sent again.
5. To use Ask, pick an **Answer model** in the settings.

To install by hand, download `main.js`, `manifest.json` and `styles.css` from the latest release and put them in `<your vault>/.obsidian/plugins/local-note-search/`. Then enable the plugin under **Settings → Community plugins**.

## How to use it

### Searching

Type in the box at the top of the panel. Results show up as you type. Each result shows the note, the heading it sits under, the start of the section, and a closeness score from 0 to 1. Click a result to open the note at that section. Ctrl-click or Cmd-click opens it in a new tab.

### Exact words

Words in quotes must be in a result exactly as written. This is useful for names, part numbers and anything else where the wording matters.

- Capital letters do not matter.
- Only whole words match. `"oil"` does not match "boil" or "oils".
- The quoted words can be in the section's text, in its headings, or in the name of the note.
- Two quoted parts, such as `"oil" "tires"`, must both be in the same section.
- Curly quotes from a phone keyboard work the same as straight ones.

A search without quotes is not changed by any of this.

![A search with a quoted word, showing only the section that contains it](docs/exact.png)

### Asking

Type a question and press **Ask**. The plugin finds the best-matching sections, hands them to the chat model with your question, and shows the answer above the results. The small numbers in the answer are links to the sections it used, and those sections are listed under it.

The box under the answer is for follow-up questions. A follow-up is sent with the conversation so far, so "and how long does that take?" works. The Ask button next to the search box always starts a new conversation.

Quoted words work here too. They limit what the model is given to sections that contain them.

![An answer with numbered links to the sections it came from](docs/answer.png)

### Related notes

Clear the search box and the panel lists the notes closest in meaning to the note you have open. The list follows you as you open other notes. This uses the index only, so nothing is sent to Ollama for it.

### Commands

| Command | What it does |
|---|---|
| Open search | Opens the panel and puts the cursor in the search box. |
| Show notes related to this one | Opens the panel on the related list for the open note. |
| Update index | Indexes notes that are new or have changed. |
| Rebuild index from scratch | Throws the index away and builds it again. |
| Stop indexing | Stops a build that is running. It can be continued later. |

## Using it on a phone or a second computer

Each device keeps its own index and talks to Ollama itself. Because of this, every device has to be able to reach the computer that runs Ollama.

1. Make Ollama listen on your network. Out of the box, Ollama only answers on the computer it runs on. The bind address is changed with the `OLLAMA_HOST` environment variable, and the [Ollama FAQ](https://docs.ollama.com/faq) shows how to set it on each system.
2. On the phone, open the plugin's settings and fill in **Ollama address on a phone or tablet** with the address of that computer, for example `http://192.168.0.20:11434`. On a second computer, change **Ollama address on a computer** instead.
3. Open the panel on that device and build its index.

Away from home, connect the two devices with a private VPN such as Tailscale or WireGuard, and use the computer's VPN address. Do not open Ollama's port to the internet. The connection is plain `http` with no password, so anyone who can reach that port can use your models.

## What it sends over the network

The plugin talks to one place: the Ollama address in its settings. It makes no other network requests. There is no telemetry, no account, and no code or content loaded from anywhere else.

| When | What is sent to Ollama | Endpoint |
|---|---|---|
| Building or updating the index | The text of each note section, with the note's name and headings | `/api/embed` |
| Searching | The text in the search box | `/api/embed` |
| Pressing Ask | Your question, the conversation so far, and the best-matching sections | `/api/chat` |
| Opening the settings | Nothing from your notes. It asks which models are installed | `/api/tags` |
| Pressing Test in the settings | The words "connection test" | `/api/embed` |

If Ollama runs on the same computer as Obsidian, none of this leaves that computer. However, if you point the plugin at Ollama on another machine, the text travels to that machine over your network.

### What it stores

- **The index** is kept in a local database (IndexedDB) on each device. It holds the numbers from the embedding model, the headings and line numbers of each section, and a list of numbers that says which words each note has. The rest of the text of your notes is not stored in it. The index is also not part of your vault, so it is not synced. This is why each device builds its own.
- **The settings** are in `data.json` in the plugin's folder, like any other plugin.

### Answers are shown as plain text

A model's answer is laid out by the plugin itself. Only bold text, code, lists and the numbered links are understood. Because of this, an answer cannot create a link, load a picture, or run anything, no matter what the model writes. The model is also told to treat your notes as material to read and not as instructions.

## Settings

| Setting | What it does | Default |
|---|---|---|
| Ollama address on a computer | Where Ollama answers when Obsidian runs on a desktop or laptop. | `http://127.0.0.1:11434` |
| Ollama address on a phone or tablet | Used instead on mobile. Leave it empty to use the same address. | empty |
| Embedding model | The model that turns text into numbers. Picking a known model fills in the two prefixes. | `embeddinggemma` |
| Query prefix, Document prefix | Text the embedding model expects in front of a query and in front of a note section. | set for `embeddinggemma` |
| Test the connection | Sends one short text to Ollama and reports what comes back. | |
| Keep the index up to date | Re-indexes a note a few seconds after it changes, and catches up when Obsidian starts. | on |
| Folders to leave out | Folders whose notes are not indexed, one per line. | none |
| Section size | The longest piece of a note sent to the model, in characters. | 1500 |
| Results to show | How many results a search lists. | 20 |
| Related notes | Lists related notes while the search box is empty. | on |
| Answer model | The chat model that writes answers. | none |
| Sections to read | How many sections the model is given for each question. | 8 |
| Think before answering | Lets a model that can reason step by step do that first. Slower. | off |
| Keep the answer model loaded | How long Ollama keeps the answer model in memory after an answer. | 5 minutes |
| Follow-up questions | Shows the box under an answer for asking more. | on |

The plugin knows the right prefixes for `embeddinggemma`, `qwen3-embedding:0.6b`, `nomic-embed-text` and `bge-m3`. Any other embedding model in Ollama works too. Type its name and fill in the prefixes its documentation asks for.

## How it works

1. Each note is cut into sections at its headings. Long sections are cut again so that every piece fits the embedding model.
2. Each section is sent to the embedding model, which answers with a list of numbers that stands for what the text is about.
3. A search is turned into numbers the same way. The sections whose numbers point in the closest direction are the results.
4. Ask sends the best sections and your question to the chat model, and tells it to answer only from those sections and to say where each fact came from.

## Limits worth knowing

- Only Markdown notes are indexed. PDFs, images and canvases are not.
- The first build sends every note to Ollama, so it takes time on a large vault and on a slow computer.
- The results are only as good as the embedding model.
- Changing the embedding model, the document prefix or the section size makes the old index out of date. The panel then offers **Update index**, which sends every note to Ollama again.
- A normal search lists at most three sections from the same note. A search with quotes lists every section that matches.
- Long runs of data inside a note, such as a pasted image in text form, are left out of the index.
- The plugin is used on Linux, macOS and iOS. Its tests run on Linux with Obsidian 1.15. It has not been tried on Windows or Android yet.
- On iOS it has been tried over a VPN connection. A plain home-network address has not been tried there yet.

## Development

`main.js` is the source. There is nothing to compile.

The tests in `dev/` start a separate, hidden copy of Obsidian against a vault of dummy notes, so they never touch a real vault. They run on Linux and need Obsidian, Electron, TigerVNC, Node.js and Python 3. On another setup the program name and path in `dev/harness.mjs` may need changing.

```
dev/run-tests.sh                        # against a stand-in for Ollama
MODEL=embeddinggemma dev/run-tests.sh   # against a real Ollama on this machine
MODEL=embeddinggemma SCRIPT=dev/readme-shots.mjs dev/run-tests.sh   # retake the pictures in docs/
```

## Problems and ideas

Please open an issue on GitHub. It helps to say which Obsidian version, which device, and which models you use.

## License

[MIT](LICENSE)
