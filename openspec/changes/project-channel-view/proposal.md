# Project channel view

## What

A project can bind one chat channel (`projects.channel_chat`, empty by default), chosen among the chats the channel bridge already follows. The board settings show the latest received messages, read-only, via `GET /api/agent-channels/messages?chat=<id>`. No server or channel is wired in code, and Topics makes no new access to the chat service. Replying from Topics and an embed are out of scope.

## State of the art

Discord's official widget lists members only; WidgetBot/Crate embeds a channel with writing but needs its own bot installed; the bot API (REST messages + Gateway, MESSAGE_CONTENT intent) reads and writes everything with a bot token; user-token clients are against Discord's ToS. Reusing the bridge we already run avoids a second bot.

Req: PROJECT-CHANNEL-01
