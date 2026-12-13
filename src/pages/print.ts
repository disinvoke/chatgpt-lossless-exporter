// Print view for PDF export: loads the self-contained conversation HTML into a sandboxed iframe,
// expands every collapsible section and opens the browser's print dialog (Save as PDF).

async function run() {
  const id = location.hash.slice(1);
  const status = document.getElementById('status')!;
  const data = await chrome.runtime.sendMessage({ type: 'clx-print-get', id }) as { html: string; title: string } | null;
  if (!data) { status.textContent = 'This print view has expired. Export the PDF again from ChatGPT.'; return; }
  document.title = data.title;
  const frame = document.getElementById('doc') as HTMLIFrameElement;
  // Scripts in the exported page are not needed for printing.
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
  frame.srcdoc = data.html;
  frame.addEventListener('load', () => {
    const d = frame.contentDocument;
    if (d) {
      d.querySelectorAll('details').forEach(x => { (x as HTMLDetailsElement).open = true; });
      d.querySelectorAll('.copy-code,.no-print').forEach(x => x.remove());
    }
    status.textContent = '';
    const imgs = d ? [...d.images] : [];
    Promise.all(imgs.map(i => i.complete ? null : new Promise(r => { i.onload = i.onerror = r; }))).then(() => setTimeout(() => frame.contentWindow?.print(), 200));
  }, { once: true });
}

document.getElementById('print')?.addEventListener('click', () => (document.getElementById('doc') as HTMLIFrameElement).contentWindow?.print());
void run();
