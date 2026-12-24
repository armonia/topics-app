/** The name of the channel the reading tab shows, for the tab and the phone's header; empty when none is known. */
import { channelName } from '../lib/channelColumn';
import { channelById, useChannelInFront, useProjectChannels } from '../state/channelColumn';

export function useChannelLabel(): string {
  const channel = channelById(useProjectChannels(), useChannelInFront());
  return channel?.name ? channelName(channel.name) : '';
}
