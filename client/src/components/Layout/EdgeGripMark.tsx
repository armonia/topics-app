/**
 * The mark that says «this edge moves», for whoever has no hover to find it
 * with: a short rounded bar on the edge, there at rest only where the pointer
 * is a finger (`.edge-grip-mark` in index.css). It is a picture and takes no
 * touch: the finger takes the edge itself (`lib/edgeGrip`).
 */
export function EdgeGripMark({ axis }: { axis: 'x' | 'y' }) {
  return <span aria-hidden="true" data-testid="edge-grip-mark" data-axis={axis} className="edge-grip-mark" />;
}
