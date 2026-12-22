# Chat images in the desktop shell, and no false signing-key alarm

An image written in markdown with a server route (`/media/...`) was a relative `<img>`, broken where the page's origin is not the server's. One renderer, `MarkdownImage`, now serves the chat, the board's comments and the `.md` preview (requirement CHAT-MEDIA-01 in `chat`). The signing key asks for the person only after a gesture: the start is silent when the server holds no key, the strip across the top of the window is gone, and the notice, in the place of the update notices, always closes (requirement PERSONKEY-ALARM-01 in `agents`).

The shots are taken with the page off the server's origin, as in the desktop shell: `before-*` on main, `review-*` with the change. The bar is `tests/e2e/chat-images-other-origin.spec.ts` and `tests/e2e/person-key-alarm.spec.ts`.
