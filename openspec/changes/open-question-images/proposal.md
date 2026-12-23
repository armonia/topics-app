# The pictures of a question, large enough to decide by looking

A question pinned with `ask_open_question` could not carry pictures: the agent wrote that they were in its message, and the person, reading the question at the top, did not find them. `ask_user_question` carried them, but as thumbnails too small to judge.

Both now take pictures in the same form and draw them with the same components: one alone takes the card's width, two or more stand in a row at least 240 pixels tall, one under the other on a phone. Each says that it enlarges, and the viewer fills the screen, zooms and moves to the other pictures. The card folds to its question when the conversation is needed (requirement OPENQ-10 in `open-questions`).

The pictures of the question are stored in the row's existing JSON column: no migration, and the rows already there are read as before.

The shots are taken with the page off the server's origin, as in the desktop shell: `before-*` without the change, `review-*` with it. The two `review-bell-*` show the bell's row. The bar is `tests/e2e/open-question-images.spec.ts`.
