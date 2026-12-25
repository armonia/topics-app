import { createContext } from 'react';

/**
 * The element a floating surface is portalled into: the layer of the dialog it
 * was opened from. `null` outside a dialog: then it is `<body>`.
 *
 * WHY. A dialog sits on the modal plane (10000), above every popover (9999), so
 * a selector opened from inside one and portalled to `<body>` lands UNDER it.
 * Two dialogs used to stay at `z-50` only to avoid that, and any menu left open
 * was then drawn over them. Hosted by the dialog's own layer, the popover keeps
 * its number and is above its dialog and below the next one.
 */
export const DialogLayerContext = createContext<HTMLElement | null>(null);
