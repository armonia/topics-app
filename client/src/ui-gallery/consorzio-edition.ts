/** The Consorzio edition of the preview (`consorzio.html`): the Consorzio di Pontesempio as the only organization. */
import { PONTESEMPIO_WORLD } from '../ui/fixtures/pontesempio-org/world';
import { makeOrgEdition } from './orbit/edition';

export const CONSORZIO_EDITION = makeOrgEdition(PONTESEMPIO_WORLD, { id: 'consorzio', storageKey: 'topics-consorzio-preview' });
