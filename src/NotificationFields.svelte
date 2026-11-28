<script lang="ts">
  import type { Notification, NotificationPolicy } from './model';

  let { policy = $bindable(), targets }: { policy: NotificationPolicy; targets: Notification[] } = $props();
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
