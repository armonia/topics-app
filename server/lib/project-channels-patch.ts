/** What a project's PATCH says of its channels: a list to store, nothing, or why it is refused. */
export type ChannelsPatch = { channelChats?: string[] } | { status: number; error: string };

export function channelsPatch(body: Record<string, unknown>, fromPerson: () => boolean): ChannelsPatch {
  // The single channel is gone: a window from before the list would save into nothing and look done.
  if (body.channelChat !== undefined) return { status: 409, error: "A project holds a list of channels now. Reload Topics to change them." };
  const chats = body.channelChats;
  if (chats === undefined) return {};
  // As for /api/project-links: an agent's credential never chooses which channels sit under a project.
  if (!fromPerson()) return { status: 403, error: "Only the person chooses the channels of a project, from the app." };
  if (!Array.isArray(chats) || !chats.every((chat) => typeof chat === "string" && /^[\w.:@-]{1,64}$/.test(chat))) {
    return { status: 400, error: "channelChats must be a list of chat ids" };
  }
  return { channelChats: chats as string[] };
}
