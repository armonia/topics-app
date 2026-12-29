//! The running services, by type.
//!
//! Every area of the port needs the others, in both directions. Instead of one
//! struct that everybody edits, a wiring file puts its services here and asks for
//! its neighbours by type when it uses them, not when it is built: that is what
//! lets two services know each other.

use std::any::{type_name, Any, TypeId};
use std::collections::HashMap;
use std::sync::{Arc, RwLock};

#[derive(Default)]
pub struct Registry {
    services: RwLock<HashMap<TypeId, Arc<dyn Any + Send + Sync>>>,
}

impl Registry {
    /// Panics on a second service of the same type: two owners of one state is a bug of the wiring.
    pub fn put<T: Any + Send + Sync>(&self, service: Arc<T>) {
        let before = self.services.write().unwrap_or_else(|p| p.into_inner()).insert(TypeId::of::<T>(), service);
        assert!(before.is_none(), "{} is installed twice", type_name::<T>());
    }

    /// The service of this type, built by `make` the first time it is asked for.
    pub fn get_or_put<T: Any + Send + Sync>(&self, make: impl FnOnce() -> T) -> Arc<T> {
        let mut services = self.services.write().unwrap_or_else(|p| p.into_inner());
        let found = services.entry(TypeId::of::<T>()).or_insert_with(|| Arc::new(make())).clone();
        found.downcast().unwrap_or_else(|_| panic!("{} is kept under another type", type_name::<T>()))
    }

    /// Puts a service of the test in the place of the one `install` built.
    #[cfg(test)]
    pub fn swap<T: Any + Send + Sync>(&self, service: Arc<T>) {
        self.services.write().unwrap_or_else(|p| p.into_inner()).insert(TypeId::of::<T>(), service);
    }

    pub fn find<T: Any + Send + Sync>(&self) -> Option<Arc<T>> {
        let found = self.services.read().unwrap_or_else(|p| p.into_inner()).get(&TypeId::of::<T>()).cloned()?;
        found.downcast().ok()
    }

    /// For a neighbour that has to be there once every `install` has run.
    pub fn get<T: Any + Send + Sync>(&self) -> Arc<T> {
        self.find().unwrap_or_else(|| panic!("{} is not installed", type_name::<T>()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_service_is_found_by_its_type_and_only_after_it_is_installed() {
        let registry = Registry::default();
        assert!(registry.find::<String>().is_none());
        registry.put(Arc::new("here".to_string()));
        assert_eq!(*registry.get::<String>(), "here");
        assert!(registry.find::<u8>().is_none());
    }

    #[test]
    #[should_panic(expected = "installed twice")]
    fn two_owners_of_one_state_are_refused() {
        let registry = Registry::default();
        registry.put(Arc::new(1u8));
        registry.put(Arc::new(2u8));
    }
}
