import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Modal } from "../../src/renderer/modal.js";

function Fixture() {
  const [open, setOpen] = useState(false);
  return <><button id="open" onClick={() => setOpen(true)}>Open commands</button>
    <button id="outside">Outside</button>
    {open && <Modal label="Commands" close={() => setOpen(false)}>
      <button id="first">First</button><button id="last" onClick={() => setOpen(false)}>Close</button>
    </Modal>}</>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
