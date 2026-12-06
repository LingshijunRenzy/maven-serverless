const dialogInvokers = new WeakMap<HTMLDialogElement, HTMLElement>();
const focusFallbackInstalled = new WeakSet<HTMLDialogElement>();

/** Opens a native modal and repairs focus return when the engine leaves focus behind. */
export function showModalWithInvoker(dialog: HTMLDialogElement, invoker: HTMLElement): void {
  if (!focusFallbackInstalled.has(dialog)) {
    focusFallbackInstalled.add(dialog);
    dialog.addEventListener("close", () => {
      const activeInvoker = dialogInvokers.get(dialog);
      dialogInvokers.delete(dialog);
      if (activeInvoker?.isConnected && document.activeElement !== activeInvoker) {
        activeInvoker.focus();
      }
    });
  }

  dialogInvokers.set(dialog, invoker);
  dialog.showModal();
}
