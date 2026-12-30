/** The ids behind each `ZoomHolds` mark: kept beside the DOM, a version can hold hundreds. */
export const HELD = new WeakMap<Element, readonly string[]>();
export const HOLDS_ATTR = 'data-zoom-holds';
