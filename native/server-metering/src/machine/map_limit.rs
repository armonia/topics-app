//! At most `limit` futures at a time, results in input order
//! (`server/lib/map-limit.ts`). The first error ends the call.

use std::future::Future;
use std::sync::Arc;

use tokio::sync::Semaphore;
use tokio::task::JoinSet;

pub async fn map_limit<T, R, E, F, Fut>(items: Vec<T>, limit: usize, task: F) -> Result<Vec<R>, E>
where
    T: Send + 'static,
    R: Send + 'static,
    E: Send + 'static,
    F: Fn(T, usize) -> Fut,
    Fut: Future<Output = Result<R, E>> + Send + 'static,
{
    let gate = Arc::new(Semaphore::new(limit.max(1)));
    let mut out: Vec<Option<R>> = items.iter().map(|_| None).collect();
    let mut running = JoinSet::new();
    let mut pending = items.into_iter().enumerate();
    loop {
        while running.len() < limit.max(1) {
            let Some((index, item)) = pending.next() else { break };
            let work = task(item, index);
            let gate = gate.clone();
            running.spawn(async move {
                let _permit = gate.acquire_owned().await;
                (index, work.await)
            });
        }
        match running.join_next().await {
            None => break,
            Some(Ok((index, result))) => {
                if let Some(slot) = out.get_mut(index) {
                    *slot = Some(result?);
                }
            }
            Some(Err(failed)) => std::panic::resume_unwind(failed.into_panic()),
        }
    }
    Ok(out.into_iter().flatten().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    #[tokio::test(flavor = "multi_thread")]
    async fn keeps_input_order_and_never_runs_more_than_the_limit() {
        let running = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let (r, p) = (running.clone(), peak.clone());
        let out: Result<Vec<u64>, ()> = map_limit(vec![30u64, 5, 20, 1, 10], 2, move |ms, _| {
            let (running, peak) = (r.clone(), p.clone());
            async move {
                peak.fetch_max(running.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(ms)).await;
                running.fetch_sub(1, Ordering::SeqCst);
                Ok(ms * 2)
            }
        })
        .await;
        assert_eq!(out, Ok(vec![60, 10, 40, 2, 20]));
        assert_eq!(peak.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn an_empty_list_a_zero_limit_and_the_first_error() {
        let none: Result<Vec<u8>, ()> = map_limit(Vec::<u8>::new(), 3, |v, _| async move { Ok(v) }).await;
        assert_eq!(none, Ok(vec![]));
        let one: Result<Vec<usize>, ()> = map_limit(vec![(), ()], 0, |(), index| async move { Ok(index) }).await;
        assert_eq!(one, Ok(vec![0, 1]));
        let failed: Result<Vec<u8>, &str> = map_limit(vec![1u8, 2], 2, |v, _| async move { if v == 2 { Err("two") } else { Ok(v) } }).await;
        assert_eq!(failed, Err("two"));
    }
}
