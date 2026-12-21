//! Detect repeated outcomes, not elapsed task time. Compare whole batches:
//! a different brush stroke may start with the exact same tool selection.
use crate::vision::Observation;
use serde_json::{Value, json};
use std::{
    collections::{HashSet, VecDeque},
    hash::{DefaultHasher, Hash, Hasher},
};

const RECENT: usize = 8;
const REPLAN: &str = "这组操作已经重复，画面没有变化或又回到了原处。请根据当前画面重新分析，保留已完成的工作，换一种方法。";
const WAITING: &str =
    "多次等待或回看同一条记录都没有得到新信息。请重新检查画面，尝试其他方法，或说明具体障碍。";

#[derive(PartialEq)]
struct Batch {
    from: Value,
    to: Value,
    actions: Vec<Value>,
}

#[derive(Default)]
pub(super) struct Recovery {
    view: Option<Value>,
    recent: VecDeque<Batch>,
    // Only check these batches on the screen where they failed.
    blocked: Vec<Vec<Value>>,
    idle: u8,
    recalled: HashSet<usize>,
    waiting: bool,
    wait_frames: VecDeque<u64>,
}

fn signature<'a>(actions: impl Iterator<Item = &'a Value>) -> Vec<Value> {
    let mut batch: Vec<_> = actions
        .map(|item| {
            let mut action = item.clone();
            if let Some(map) = action.as_object_mut() {
                map.shift_remove("policy");
            }
            if let Some(key) = action["key"].as_str() {
                action["key"] = json!(
                    key.to_ascii_lowercase()
                        .replace("command", "cmd")
                        .replace(' ', "")
                );
            }
            action
        })
        .collect();
    // Moving the cursor aside after a stroke does not change the stroke.
    if batch.len() > 1 && batch.last().is_some_and(|a| a["op"] == "move") {
        batch.pop();
    }
    batch
}

impl Recovery {
    pub(super) fn observe(
        &mut self,
        frame: &Value,
        inputs: &[Value],
        report: &Observation,
    ) -> Option<&'static str> {
        let view = json!([frame["pid"], frame["displayID"], frame["token"]]);
        let from = self.view.replace(view.clone())?;
        if inputs.is_empty() {
            // Only a real screen change breaks a run of passive waits. A new
            // timestamp on the same screenshot is not new information.
            if report.progress {
                self.blocked.clear();
                self.recent.clear();
                if self.waiting {
                    // A blinking cursor or alternating spinner is not a
                    // series of new results. Retain no extra screen images.
                    let mut hash = DefaultHasher::new();
                    frame["jpeg"].as_str().hash(&mut hash);
                    let fingerprint = hash.finish();
                    if !self.wait_frames.contains(&fingerprint) {
                        self.idle = 0;
                    }
                    if self.wait_frames.len() == RECENT {
                        self.wait_frames.pop_front();
                    }
                    self.wait_frames.push_back(fingerprint);
                }
            }
            self.waiting = false;
            return None;
        }
        self.idle = 0;
        self.waiting = false;
        self.wait_frames.clear();
        self.recalled.clear();
        self.blocked.clear();
        let switched = from != view;
        if report.progress && !switched {
            self.recent.clear();
            return None;
        }
        if self.recent.len() == RECENT {
            self.recent.pop_front();
        }
        self.recent.push_back(Batch {
            from,
            to: view.clone(),
            actions: signature(inputs.iter()),
        });
        // Require two complete trips around the same cycle. A single undo,
        // navigation back to a file or a failed first attempt is normal.
        let steps = self.recent.make_contiguous();
        let end = steps.len();
        for n in 1..=end / 2 {
            let cycle = &steps[end - n..];
            if cycle[0].from == view && cycle == &steps[end - 2 * n..end - n] {
                self.blocked.push(cycle[0].actions.clone());
            }
        }
        self.check_batch().then_some(REPLAN)
    }

    pub(super) fn check_batch(&self) -> bool {
        !self.blocked.is_empty()
    }

    pub(super) fn rejects(&self, actions: &VecDeque<Value>) -> bool {
        self.check_batch() && self.blocked.contains(&signature(actions.iter()))
    }

    // A model may also spin without posting any input. New valid recall
    // entries are useful even if the underlying screen hasn't moved.
    pub(super) fn passive(
        &mut self,
        wait: bool,
        index: Option<usize>,
    ) -> Result<Option<&'static str>, &'static str> {
        self.waiting = wait;
        self.idle = if index.is_some_and(|i| self.recalled.insert(i)) {
            1
        } else {
            self.idle.saturating_add(1)
        };
        match self.idle {
            3 => Ok(Some(WAITING)),
            6.. => Err("多次重新检查后仍在重复等待或回看相同记录，没有获得新信息。"),
            _ => Ok(None),
        }
    }

    pub(super) fn wait_ms(&self) -> u64 {
        // Space out observations when a page is still loading.
        super::RETRY * u64::from(self.idle.max(1))
    }
}
