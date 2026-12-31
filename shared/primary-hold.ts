/**
 * The boot wait of a primary back from being away (track T9 of
 * `openspec/changes/nodo-principale-a-mano`), as the server reports it to the
 * interface: whether writes are held, and which paired nodes already confirmed
 * this server is still the primary at its epoch. Machine names only, no secret.
 */
export interface PrimaryHoldNode {
  id: string;
  name: string;
}

export interface PrimaryHoldStatus {
  active: boolean;
  epoch: number;
  confirmed: PrimaryHoldNode[];
  missing: PrimaryHoldNode[];
  /** This server writes, but these nodes never confirmed it since the boot. */
  unconfirmed?: PrimaryHoldNode[];
  /** This server launched cards until a day ago, and now takes this computer for the primary: nobody ordered the move. */
  stoppedBy?: PrimaryHoldNode;
}

export const PRIMARY_HOLD_PATH = "/api/machines/primary-hold";
export const PRIMARY_HOLD_RELEASE_PATH = "/api/machines/primary-hold/release";
