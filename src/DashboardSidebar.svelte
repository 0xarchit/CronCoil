<script lang="ts">
  import { tick } from 'svelte';
  import { Activity, CalendarClock, Clock3, Earth, Gauge, List, LogOut, Menu, Moon, Settings, Siren, Sun, X } from '@lucide/svelte';

  let { route, timezone, release, dark, mobileOpen = $bindable(), toggleTheme, signOut }: {
    route: string; timezone: string; release?: string; dark: boolean;
    mobileOpen: boolean; toggleTheme: () => void; signOut: () => void;
  } = $props();

  let drawer = $state<HTMLDialogElement>();
  let closeButton = $state<HTMLButtonElement>();
  $effect(() => {
    if (!drawer) return;
    if (mobileOpen && !drawer.open) {
      drawer.showModal();
      void tick().then(() => { if (drawer?.open) closeButton?.focus(); });
    } else if (!mobileOpen && drawer.open) drawer.close();
  });

  const sections = [
    { label: 'Overview', href: '/', icon: Gauge },
    { label: 'Operations', href: '/operations', icon: Siren },
    { label: 'Jobs', href: '/jobs', icon: CalendarClock },
    { label: 'Heartbeat Monitors', href: '/heartbeats', icon: Activity },
    { label: 'Status Pages', href: '/status-pages', icon: Earth },
    { label: 'Logs', href: '/logs', icon: List },
    { label: 'Settings', href: '/settings', icon: Settings },
  ];
</script>

{#snippet brand()}
  <a class="brand" href="/" aria-label="CronCoil home"><img class="brand-mark" src="/assets/croncoil-mark.svg" width="34" height="34" alt=""/><span class="side-label">CronCoil</span></a>
{/snippet}

<aside class="sidebar" id="dashboard-sidebar">
  <div class="side-top">
    {@render brand()}
    <button type="button" class="icon menu" aria-haspopup="dialog" aria-expanded={mobileOpen} aria-controls="mobile-nav" aria-label="Open navigation" onclick={() => mobileOpen = true}>
      <Menu size={21}/>
    </button>
  </div>
  {@render navigation()}
</aside>

<dialog bind:this={drawer} class="nav-drawer" id="mobile-nav" aria-label="Workspace navigation"
  oncancel={(event) => { event.preventDefault(); mobileOpen = false; }}>
  <div class="drawer-panel">
    <div class="side-top">
      {@render brand()}
      <button bind:this={closeButton} type="button" class="icon menu" aria-label="Close navigation" onclick={() => mobileOpen = false}><X size={21}/></button>
    </div>
    {@render navigation()}
  </div>
  <button type="button" class="drawer-dismiss" tabindex="-1" aria-hidden="true" onclick={() => mobileOpen = false}></button>
</dialog>

{#snippet navigation()}
  <div class="side-content">
    <nav aria-label="Main navigation">
      {#each sections as section (section.href)}
        {@const active = route === section.href || route.startsWith(section.href + '/')}
        <a href={section.href} class:active aria-label={section.label} title={section.label} aria-current={active ? 'page' : undefined}>
          <section.icon size={18} aria-hidden="true"/><span class="side-label">{section.label}</span>
        </a>
      {/each}
    </nav>
    <div class="side-foot">
      <div class="zone" title={'Schedule timezone: ' + timezone}><Clock3 size={17} aria-hidden="true"/><span class="side-label"><small>Schedule timezone</small>{timezone}</span></div>
      <button class="quiet" aria-label={dark ? 'Light mode' : 'Dark mode'} onclick={toggleTheme}>
        {#if dark}<Sun size={17}/>{:else}<Moon size={17}/>{/if}<span class="side-label">{dark ? 'Light mode' : 'Dark mode'}</span>
      </button>
      <button class="quiet" aria-label="Sign out" onclick={signOut}><LogOut size={17}/><span class="side-label">Sign out</span></button>
      {#if release}<span class="side-release side-label">Worker v{release}</span>{/if}
    </div>
  </div>
{/snippet}
