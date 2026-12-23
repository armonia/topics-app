import { internalRequest, STOP_CAUSE_HEADER } from "./abort-cause";

type TasksHandler = (req: Request, url: URL, pathname: string, method: string) => Promise<Response | null> | Response | null;

/**
 * The board's own DELETE of a card on behalf of a node or a delegation: it goes through the
 * board route so "stop the agent, then archive" has one implementation. `keepRemote=1`: the
 * run archived here is an old copy of an origin card that may restart from the same branch,
 * so its draft pull request and origin branch are not swept (84514a12, 18/12).
 */
export function createDelegatedBoardDelete(tasksRouter: TasksHandler) {
  return (projectId: string, taskId: string) => {
    const url = new URL(`http://localhost/api/boards/${projectId}/tasks/${taskId}?keepRemote=1`);
    const req = internalRequest(url, { method: "DELETE", headers: { [STOP_CAUSE_HEADER]: "superseded" } });
    return tasksRouter(req, url, url.pathname, "DELETE");
  };
}
