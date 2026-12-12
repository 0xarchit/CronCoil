<script lang="ts">
  import { AlertDialog } from 'bits-ui';

  type Confirmation = {
    title: string;
    description: string;
    label: string;
    trigger?: HTMLElement;
    run: () => void;
  };

  let open = $state(false);
  let request = $state.raw<Confirmation>();
  let cancelButton = $state<HTMLButtonElement | null>(null);

  export function show(confirmation: Confirmation) {
    request = confirmation;
    open = true;
  }

  export function close() { open = false; }

  function confirm() {
    const action = request?.run;
    open = false;
    action?.();
  }

  function restoreFocus(event: Event) {
    event.preventDefault();
    const trigger = request?.trigger;
    const target = trigger?.isConnected && !trigger.matches(':disabled')
      ? trigger : document.getElementById('main-content');
    target?.focus({ preventScroll: true });
  }
</script>

<AlertDialog.Root bind:open>
  <AlertDialog.Portal>
    <AlertDialog.Overlay class="confirmation-overlay"/>
    <AlertDialog.Content class="confirmation" onCloseAutoFocus={restoreFocus}
      onOpenAutoFocus={(event) => {
        if (!cancelButton) return;
        event.preventDefault();
        cancelButton.focus({ preventScroll: true });
      }}>
      <AlertDialog.Title class="confirmation-title">{request?.title}</AlertDialog.Title>
      <AlertDialog.Description class="confirmation-description">{request?.description}</AlertDialog.Description>
      <div class="confirmation-actions">
        <AlertDialog.Cancel bind:ref={cancelButton}>Cancel</AlertDialog.Cancel>
        <button type="button" class="confirmation-submit" onclick={confirm}>{request?.label}</button>
      </div>
    </AlertDialog.Content>
  </AlertDialog.Portal>
</AlertDialog.Root>
