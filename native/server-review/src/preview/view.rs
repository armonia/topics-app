//! Which view of the app the preview of a card photographs, from the files of its diff.

use std::sync::LazyLock;

use regex::Regex;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewView {
    Sidebar,
    Tabs,
    Board,
    Chat,
}

impl PreviewView {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sidebar => "sidebar",
            Self::Tabs => "tabs",
            Self::Board => "board",
            Self::Chat => "chat",
        }
    }
}

/// What the preview script writes in the deep-link file when no view applies.
pub const NO_RELEVANT_PAGE: &str = "!none";

/// Ordered: the first rule that matches a file decides that file's view.
static RULES: LazyLock<Vec<(Regex, PreviewView)>> = LazyLock::new(|| {
    use PreviewView::*;
    [
        (r"^client/src/components/Sidebar/", Sidebar),
        (r"^client/src/app/(AppSidebar|SidebarHeader)\.", Sidebar),
        (r"^client/src/hooks/useSidebar", Sidebar),
        (r"^client/src/components/Layout/BoardTab", Board),
        (r"^client/src/components/Layout/(PaneTabBar|TabSlot|SquareTabMark|tabDensity|titleTab)", Tabs),
        (r"^client/src/ui/shell/TabBar", Tabs),
        (r"^client/src/components/Board/", Board),
        (r"^client/src/lib/openTaskLink", Board),
        (r"^client/src/components/Chat/", Chat),
    ]
    .into_iter()
    .map(|(pattern, view)| (Regex::new(pattern).expect("a literal"), view))
    .collect()
});

/// Test files never decide the view: they show nothing.
static IGNORED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.(test|spec)\.[cm]?[jt]sx?$|^tests/|\.md$").expect("a literal"));

/// The view most files point at; a tie goes to the view whose rule comes first.
pub fn pick_preview_view<S: AsRef<str>>(files: &[S]) -> Option<PreviewView> {
    let hits: Vec<PreviewView> = files
        .iter()
        .map(AsRef::as_ref)
        .filter(|file| !IGNORED.is_match(file))
        .filter_map(|file| RULES.iter().find(|(rule, _)| rule.is_match(file)).map(|(_, view)| *view))
        .collect();
    let mut best = None;
    let mut best_count = 0;
    for (_, view) in RULES.iter() {
        let count = hits.iter().filter(|hit| *hit == view).count();
        if count > best_count {
            best = Some(*view);
            best_count = count;
        }
    }
    best
}
