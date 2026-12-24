() => {
          const c = document.getElementById("__topics_observe_overlay");
          if (c)
            c.remove();
          const indexed = document.querySelectorAll("[data-topics-idx]");
          for (const node of Array.from(indexed))
            node.removeAttribute("data-topics-idx");
        }
