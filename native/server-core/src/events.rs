//! Frames for the app's sockets. Bun holds them today, so a frame goes there;
//! when slice S4 moves the sockets only the inside of this changes.

use serde_json::Value;
use tokio::sync::mpsc;

use crate::Bun;

#[derive(Clone)]
pub struct Events {
    queue: mpsc::UnboundedSender<Value>,
}

impl Events {
    /// Needs a running tokio runtime: the frames leave from one task, in order.
    pub fn new(bun: Bun) -> Self {
        let (queue, mut frames) = mpsc::unbounded_channel::<Value>();
        tokio::spawn(async move {
            while let Some(frame) = frames.recv().await {
                match bun.call("POST", "/__front/publish", frame).await {
                    Ok(reply) if reply.status < 300 => {}
                    Ok(reply) => eprintln!("[front] event not delivered: {}", reply.status),
                    Err(error) => eprintln!("[front] event not delivered: {error}"),
                }
            }
        });
        Self { queue }
    }

    /// Queues a frame for every connected client (`ctx.broadcastToAll` of Bun).
    pub fn publish(&self, frame: Value) {
        let _ = self.queue.send(frame);
    }
}
