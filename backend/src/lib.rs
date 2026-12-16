pub mod bridge;
pub use bridge::Bridge;
pub type Trace = std::sync::Arc<dyn Fn(serde_json::Value) + Send + Sync>;

pub mod archive;
pub mod av;
pub mod computer;
pub mod desktop;
pub mod planner;
pub mod speech;
pub mod vision;
