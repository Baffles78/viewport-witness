// Progressive enhancement for the public HTML pages: copy buttons, install tabs and click counts.
// Every page works without it. Counts go to Google Analytics only when its tag is on the page, and
// carry a fixed label from the markup (data-event, data-item), never typed or copied text.
;(() => {
  const send = (name, item) => {
    if (typeof window.gtag === 'function')
      window.gtag('event', name, { content_type: location.pathname, content_id: item })
  }
  const status = document.createElement('p')
  status.className = 'sr'
  status.setAttribute('aria-live', 'polite')
  document.querySelector('main').append(status)

  for (const block of document.querySelectorAll('.cmd[data-event]')) {
    const text = block.querySelector('pre')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'copy'
    button.textContent = 'Copy'
    let reset
    const count = () => send(block.dataset.event, block.dataset.item)
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text.textContent)
        button.textContent = status.textContent = 'Copied'
        count()
      } catch {
        // Clipboard blocked: select the text so a keyboard copy works.
        getSelection().selectAllChildren(text)
        button.textContent = status.textContent = 'Press Ctrl+C or Cmd+C'
      }
      clearTimeout(reset)
      reset = setTimeout(() => {
        button.textContent = 'Copy'
        status.textContent = ''
      }, 2500)
    })
    // Selecting the command by hand counts too.
    text.addEventListener('copy', count)
    block.querySelector('.cmd-head').append(button)
  }

  for (const link of document.querySelectorAll('a[data-event]'))
    link.addEventListener('click', () => send(link.dataset.event, link.dataset.item))

  const seen = new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries)
      if (isIntersecting) {
        seen.unobserve(target)
        send(target.dataset.view, target.id)
      }
  })
  for (const el of document.querySelectorAll('[data-view]')) seen.observe(el)

  // Stacked, headed sections become tabs: arrow keys, Home and End move between them.
  document.querySelectorAll('[data-tabs]').forEach((group, g) => {
    const list = document.createElement('div')
    list.setAttribute('role', 'tablist')
    list.setAttribute('aria-label', group.dataset.tabs)
    const panels = [...group.children]
    const tabs = panels.map((panel, i) => {
      const heading = panel.querySelector('h3')
      heading.hidden = true
      const tab = document.createElement('button')
      tab.type = 'button'
      tab.id = `tab-${g}-${i}`
      tab.textContent = heading.textContent
      tab.translate = false
      tab.setAttribute('role', 'tab')
      panel.id ||= `panel-${g}-${i}`
      tab.setAttribute('aria-controls', panel.id)
      panel.setAttribute('role', 'tabpanel')
      panel.setAttribute('aria-labelledby', tab.id)
      panel.style.marginTop = '0'
      return tab
    })
    const select = (at) =>
      tabs.forEach((tab, i) => {
        tab.setAttribute('aria-selected', String(i === at))
        tab.tabIndex = i === at ? 0 : -1
        panels[i].hidden = i !== at
      })
    tabs.forEach((tab, i) => {
      tab.addEventListener('click', () => select(i))
      tab.addEventListener('keydown', (event) => {
        const last = tabs.length - 1
        const to = {
          ArrowRight: i === last ? 0 : i + 1,
          ArrowLeft: i === 0 ? last : i - 1,
          Home: 0,
          End: last,
        }[event.key]
        if (to === undefined) return
        event.preventDefault()
        select(to)
        tabs[to].focus()
      })
    })
    list.append(...tabs)
    group.prepend(list)
    select(0)
  })
})()
