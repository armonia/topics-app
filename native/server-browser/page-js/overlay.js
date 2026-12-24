(els) => {
      const old = document.getElementById("__topics_observe_overlay");
      if (old)
        old.remove();
      const colors = ["#16a34a", "#eab308", "#dc2626"], container = document.createElement("div");
      container.id = "__topics_observe_overlay";
      container.style.cssText = [
        "position:absolute",
        "top:0",
        "left:0",
        "width:100%",
        "height:100%",
        "pointer-events:none",
        "z-index:2147483647"
      ].join(";");
      for (const el of els) {
        const color = colors[(el.id - 1) % colors.length], box = document.createElement("div");
        box.style.cssText = [
          "position:absolute",
          `left:${el.bbox.x}px`,
          `top:${el.bbox.y}px`,
          `width:${el.bbox.width}px`,
          `height:${el.bbox.height}px`,
          `border:2px solid ${color}`,
          "box-sizing:border-box",
          "pointer-events:none"
        ].join(";");
        const label = document.createElement("span");
        label.textContent = String(el.id);
        label.style.cssText = [
          "position:absolute",
          "top:-20px",
          "left:0",
          "padding:1px 6px",
          `background:${color}`,
          "color:#ffffff",
          "font-family:system-ui,sans-serif",
          "font-size:12px",
          "font-weight:600",
          "border-radius:2px",
          "white-space:nowrap"
        ].join(";");
        box.appendChild(label);
        container.appendChild(box);
      }
      document.body.appendChild(container);
    }
