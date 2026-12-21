# Project channel view

## Da decidere

Whether to build the project setting «channel» and the view on top of the read endpoint (recommended), or an embed.

## What

A read-only endpoint, `GET /api/agent-channels/messages?chat=<id>`, gives the latest messages the channel bridge received in one chat. No new access to the chat service, no hard-wired server or channel. Replies are not stored by the bridge, so sending from Topics needs a separate decision.
