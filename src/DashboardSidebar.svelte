<script lang="ts">
  import { Activity, CalendarClock, Clock3, Gauge, List, LogOut, Menu, Moon, Settings, Sun, X } from '@lucide/svelte';

  let { route, timezone, release, dark, mobileOpen = $bindable(), mobileToggle = $bindable(), toggleTheme, signOut }: {
    route: string; timezone: string; release?: string; dark: boolean;
    mobileOpen: boolean; mobileToggle?: HTMLButtonElement; toggleTheme: () => void; signOut: () => void;
  } = $props();

  const sections = [
    { label: 'Overview', href: '/', icon: Gauge },
    { label: 'Monitors', href: '/monitors', icon: Activity },
    { label: 'Jobs', href: '/jobs', icon: CalendarClock },
    { label: 'Logs', href: '/logs', icon: List },
    { label: 'Settings', href: '/settings', icon: Settings },
  ];
</script>

<aside class:open={mobileOpen} class="sidebar" id="dashboard-sidebar">
  <div class="side-top">
    <a class="brand" href="/" aria-label="CronCoil home"><img class="brand-mark" src="/assets/croncoil.svg" width="34" height="34" alt=""/><span class="side-label">CronCoil</span></a>
    <button bind:this={mobileToggle} type="button" class="icon menu" aria-expanded={mobileOpen} aria-controls="primary-nav" aria-label="Toggle navigation" onclick={() => mobileOpen = !mobileOpen}>
      {#if mobileOpen}<X size={21}/>{:else}<Menu size={21}/>{/if}
    </button>
  </div>
  <div class="side-content" id="primary-nav">
    <nav aria-label="Main navigation">
      {#each sections as section (section.href)}
        {@const active = route === section.href || route.startsWith(section.href + '/')}
        <a href={section.href} class:active aria-label={section.label} aria-current={active ? 'page' : undefined}>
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
</aside>
