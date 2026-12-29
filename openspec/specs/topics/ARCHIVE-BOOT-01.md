### Requirement: ARCHIVE-BOOT-01 - An archived chat is off the boot path, and nothing of it is lost

The list the window loads at start SHALL carry the live chats only. An archived chat SHALL NOT be in it, nor in the sidebar while archived rows are off, nor in the copy of the live chats the device keeps, once that copy has been written over with the new list. The archive SHALL be loaded after the first frame and SHALL NOT be kept on the device. Showing archived rows SHALL bring the chat's row back, and opening it SHALL restore the chat.

#### Scenario: The window starts after a chat was archived elsewhere
- **GIVEN** a chat this device keeps a copy of, archived from another device
- **WHEN** the window reloads
- **THEN** the boot list and the sidebar SHALL NOT hold it, and the device's copy SHALL drop it when the boot list is written over it

#### Scenario: The chat comes back from the archive
- **GIVEN** an archived chat, with archived rows shown
- **WHEN** the person opens its row
- **THEN** its tab SHALL open and the chat SHALL no longer be archived
