<script lang="ts">
  import { Copy, Ellipsis, Pause, Play, Trash2 } from '@lucide/svelte';
  import { DropdownMenu } from 'bits-ui';
  import type { Job } from './model';
  let { job, pending, action, remove }: {
    job: Job;
    pending: boolean;
    action: (command: 'pause' | 'resume' | 'duplicate') => void;
    remove: (trigger?: HTMLButtonElement) => void;
  } = $props();
  let trigger = $state<HTMLButtonElement | null>(null);
  let openingConfirmation = false;
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger bind:ref={trigger} class="icon" disabled={pending}
    aria-label={'More actions for ' + job.name} title="More actions"><Ellipsis size={16}/></DropdownMenu.Trigger>
  <DropdownMenu.Portal>
    <DropdownMenu.Content align="end" sideOffset={6} collisionPadding={12} class="job-action-menu"
      aria-label={'Actions for ' + job.name}
      onCloseAutoFocus={(event) => {
        if (openingConfirmation) event.preventDefault();
        openingConfirmation = false;
      }}>
      <DropdownMenu.Group>
        {#if ['active', 'paused', 'blocked'].includes(job.state)}
          <DropdownMenu.Item onSelect={() => action(job.enabled ? 'pause' : 'resume')}>
            {#if job.enabled}<Pause size={16}/> Pause{:else}<Play size={16}/> Resume{/if}
          </DropdownMenu.Item>
        {/if}
        <DropdownMenu.Item onSelect={() => action('duplicate')}><Copy size={16}/> Duplicate</DropdownMenu.Item>
      </DropdownMenu.Group>
      <DropdownMenu.Separator/>
      <DropdownMenu.Group>
        <DropdownMenu.Item class="danger" onSelect={() => {
          openingConfirmation = true;
          remove(trigger ?? undefined);
        }}><Trash2 size={16}/> Delete</DropdownMenu.Item>
      </DropdownMenu.Group>
    </DropdownMenu.Content>
  </DropdownMenu.Portal>
</DropdownMenu.Root>
