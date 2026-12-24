/// `projectIdForPath` of `shared/board.ts` (card of the board).
pub trait BoardIds {
    fn project_id_for_path(&self, path: &str) -> String;
}
