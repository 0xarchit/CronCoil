<script lang="ts">
  import { requestBodyLimit, type RequestConfig } from './model';

  let { body = $bindable(), validation, submitted }: {
    body: RequestConfig['body']; validation: string; submitted: boolean;
  } = $props();

  const format = new Intl.NumberFormat('en-US').format;
  const examples = { json: '{"enabled": true}', text: 'run inventory sync', form: 'name=inventory&enabled=true' };
  let showValidation = $derived(!!validation && (submitted || body.value.length > 0));
</script>

<div class="request-body">
  <label>Body format<select bind:value={body.type}>
    <option value="none">No body</option><option value="json">JSON</option>
    <option value="text">Plain text</option><option value="form">URL-encoded form</option>
  </select></label>
  {#if body.type !== 'none'}
    <label for="request-body">Request body</label>
    <textarea id="request-body" class="mono" rows="5" spellcheck="false" bind:value={body.value}
      placeholder={examples[body.type]} aria-invalid={showValidation}
      aria-describedby={showValidation ? 'body-size body-error' : 'body-size'}></textarea>
    {#if showValidation}<small id="body-error" class="field-error">{validation}</small>{/if}
    <small id="body-size" class="body-size">{format(body.value.length)} / {format(requestBodyLimit)} UTF-16 code units</small>
  {/if}
</div>
