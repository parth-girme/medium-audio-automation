# Medium Audio Automation

Never read a long Medium post again. This Google Apps Script project watches Medium authors you choose and, when one publishes a new post, converts it to audio, saves it to your Google Drive and emails you the link.

Runs entirely in Google's cloud on a free time-driven trigger, so your computer can be off. No paid services needed.

## How it works

1. A trigger runs `checkNewPosts` every 10 minutes.
2. It reads each author's Medium RSS feed (`medium.com/feed/@username`).
3. Posts not seen before are cleaned into speakable text: images and code blocks are skipped, URLs are read as "link".
4. The text is split into chunks and sent to the Gemini TTS API.
5. Finished chunks are saved as checkpoints, so long posts continue in the next run instead of hitting Apps Script's 6-minute limit.
6. The chunks are joined into a WAV file and saved to `Medium Audio/<Person>/` in Drive.
7. You get an email with a Drive link and the original Medium link.

## Setup

1. Go to [script.google.com](https://script.google.com) and create a new project.
2. Paste `src/Code.gs` into `Code.gs` and copy `appsscript.json` into the manifest (Project Settings → show manifest).
3. Get a free Gemini API key at [aistudio.google.com](https://aistudio.google.com).
4. In Project Settings → Script properties, add `GEMINI_API_KEY` with your key.
5. Edit `AUTHOR_FOLDERS` with the Medium usernames (without `@`) you want to follow and the folder name for each.
6. Run `initSeen` once, so existing posts are not converted. Approve the permissions when asked.
7. Run `setupTrigger` once to start the 10-minute timer.

To test: run `forgetLatestPost`, then `checkNewPosts`.

## Notes and limits

- Uses the Gemini TTS free tier. Free-tier limits and model names can change.
- Member-only posts only expose a preview in RSS, so only the preview is converted.
- Audio is saved as WAV (about 3 MB per minute).
- For personal listening only. Respect authors' rights and Medium's terms, and don't redistribute the audio.

## License

MIT