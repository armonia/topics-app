/** Whether a native view has drawn its first page yet, told from what the pane hears of it. */

/** The first page is here: a load was seen to end, or the page said its title. */
export function firstPageArrived(sawLoading: boolean, loading: boolean, title: string): boolean {
  return (sawLoading && !loading) || title !== '';
}

export interface HeardOfView { viewId: string | null; loading: boolean; title: string }
export interface FirstPageState extends HeardOfView { sawLoading: boolean; arrived: boolean }

export function firstPageStart(heard: HeardOfView): FirstPageState {
  return { ...heard, sawLoading: heard.loading, arrived: firstPageArrived(heard.loading, heard.loading, heard.title) };
}

/** The same object back when nothing changed, so a render can compare and stop. */
export function firstPageNext(state: FirstPageState, heard: HeardOfView): FirstPageState {
  // A new view waits again: the title still written is the page of the one before.
  if (heard.viewId !== state.viewId) return { ...heard, sawLoading: heard.loading, arrived: false };
  if (heard.loading === state.loading && heard.title === state.title) return state;
  const sawLoading = state.sawLoading || heard.loading;
  return { ...heard, sawLoading, arrived: state.arrived || firstPageArrived(sawLoading, heard.loading, heard.title) };
}
