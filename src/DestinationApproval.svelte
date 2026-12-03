<script lang="ts">
  import { CheckCircle2, LoaderCircle, Shield } from '@lucide/svelte';
  import { tick } from 'svelte';
  import { message } from './client';

  let { url, allowlist, busy = $bindable(false), approveHost, editing = false }: {
    url: string; allowlist: string[]; busy: boolean; editing?: boolean; approveHost: (host: string) => Promise<void>;
  } = $props();
  let host = $derived.by(() => {
    try {
      const parsed = new URL(url.trim());
      if (parsed.protocol === 'https:' && !parsed.port && !parsed.username && !parsed.password && !parsed.hash &&
          parsed.hostname.includes('.') && !parsed.hostname.endsWith('.') && !/^\d+(?:\.\d+)+$/.test(parsed.hostname) &&
          parsed.hostname !== location.hostname) return parsed.hostname;
    } catch { /* The request URL input handles incomplete values. */ }
    return '';
  });
  let approved = $derived(allowlist.includes(host));
  let failure = $state<{ host: string; message: string }>();
  let approvedMessage = $state<HTMLParagraphElement>();

  async function approve(event: MouseEvent) {
    if (!host || approved || busy) return;
    const requested = host;
    const button = event.currentTarget;
    busy = true;
    failure = undefined;
    try {
      await approveHost(requested);
      await tick();
      if (host === requested && document.activeElement === document.body) approvedMessage?.focus();
    } catch (error) {
      failure = { host: requested, message: message(error) };
    } finally {
      busy = false;
      if (failure && button instanceof HTMLButtonElement && document.activeElement === document.body) {
        await tick();
        if (button.isConnected) button.focus();
      }
    }
  }
</script>

{#if host && !approved}
  <div class="destination-approval">
    <p class="help">Allow CronCoil to send requests to <strong>{host}</strong>. Only approve hosts you trust.</p>
    <button type="button" disabled={busy} onclick={approve}>
      {#if busy}<LoaderCircle class="spin" size={16}/>{:else}<Shield size={16}/>{/if} {busy ? 'Approving…' : 'Approve ' + host}
    </button>
    {#if failure?.host === host}<p class="field-error" role="alert">{failure.message}</p>{/if}
  </div>
{:else if host}
  <p class="destination-approved help" bind:this={approvedMessage} tabindex="-1" role="status"><CheckCircle2 size={16}/> <span><strong>{host}</strong> is approved.</span></p>
{:else if url.trim() || !editing}
  <p class="help">Use a public HTTPS URL. Manage approved hosts in <a href="/settings">Settings</a>.</p>
{/if}
