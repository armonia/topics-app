//! What has to happen before the process ends. Bun's `gracefulShutdown`
//! (`server/boot/timers-shutdown.ts`) calls every subsystem by name; here each
//! one registers its own step and the server that starts them runs them, in the
//! order they were registered, before the database is closed.

use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;
use std::time::Duration;

type Step = Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send>;

#[derive(Default)]
pub struct ShutdownHooks {
    steps: Mutex<Vec<(&'static str, Step)>>,
}

impl ShutdownHooks {
    pub fn register<F, Fut>(&self, name: &'static str, step: F)
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.steps.lock().unwrap_or_else(|p| p.into_inner()).push((name, Box::new(move || Box::pin(step()))));
    }

    /// Runs every step once. One that panics or overruns `each` does not stop the rest.
    pub async fn run(&self, each: Duration) {
        let steps = std::mem::take(&mut *self.steps.lock().unwrap_or_else(|p| p.into_inner()));
        for (name, step) in steps {
            let running = tokio::spawn(async move { step().await });
            match tokio::time::timeout(each, running).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => eprintln!("[Shutdown] {name}: {error}"),
                Err(_) => eprintln!("[Shutdown] {name}: still running after {} ms, going on", each.as_millis()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn steps_run_once_in_order_and_a_stuck_one_does_not_hold_the_rest() {
        let hooks = ShutdownHooks::default();
        let said = Arc::new(Mutex::new(Vec::new()));
        for name in ["first", "stuck", "last"] {
            let said = said.clone();
            hooks.register(name, move || async move {
                if name == "stuck" {
                    std::future::pending::<()>().await;
                }
                said.lock().unwrap().push(name);
            });
        }
        hooks.run(Duration::from_millis(20)).await;
        hooks.run(Duration::from_millis(20)).await;
        assert_eq!(*said.lock().unwrap(), ["first", "last"]);
    }
}
