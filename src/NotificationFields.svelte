<script lang="ts">
  import type { Notification, NotificationPolicy } from './model';

  let { policy = $bindable(), targets, heartbeatHint = false }: {
    policy: NotificationPolicy; targets: Notification[]; heartbeatHint?: boolean;
  } = $props();
  let heartbeatEvents = $derived(policy.events.filter(event => event === 'failure' || event === 'recovery'));
  let heartbeatWarning = $derived(!heartbeatHint || !policy.notificationIds.length || !policy.events.length ? '' :
    !heartbeatEvents.length ? 'Heartbeat monitors using workspace defaults receive neither Failure nor Recovery alerts because Repeated failure does not apply to heartbeats.'
    : !heartbeatEvents.includes('failure') ? 'Heartbeat monitors using workspace defaults will not receive failure alerts because Failure is not selected.' : '');
</script>

<fieldset class="grid gap-2">
  <legend>Destinations</legend>
  {#each targets as target (target.id)}
    <label class="check"><input type="checkbox" bind:group={policy.notificationIds} value={target.id}/>
      {target.name} <small>{target.type}{target.topicId != null ? ' · Topic ' + target.topicId : ''}</small>
    </label>
  {:else}
    <p class="help">Add a notification destination in Settings.</p>
  {/each}
</fieldset>
<fieldset>
  <legend>Events</legend>
  <div class="check-group">
    <label class="check"><input type="checkbox" bind:group={policy.events} value="failure"/> Failure</label>
    <label class="check"><input type="checkbox" bind:group={policy.events} value="repeated"/> Repeated failure</label>
    <label class="check"><input type="checkbox" bind:group={policy.events} value="recovery"/> Recovery</label>
  </div>
</fieldset>
{#if policy.events.includes('repeated')}
  <label>Consecutive failures<input type="number" min="2" max="50" bind:value={policy.threshold} required/></label>
{/if}
{#if policy.notificationIds.length && !policy.events.length}
  <p class="help" role="status">No alerts are sent while no events are selected.</p>
{/if}
{#if heartbeatHint}
  <p class="help">Heartbeat monitors only use Failure and Recovery events. Effective heartbeat events: {heartbeatEvents.length ? heartbeatEvents.join(', ') : 'none'}.</p>
  {#if heartbeatWarning}<p class="field-error" role="alert">{heartbeatWarning}</p>{/if}
{/if}
