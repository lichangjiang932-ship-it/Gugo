import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'
import DesktopPetWindow from '../../src/pages/ChatSplit/DesktopPetWindow.jsx'

function pointerEvent(dom, type, values) {
  const event = new dom.window.Event(type, { bubbles: true, cancelable: true })
  const coordinates = {
    clientX: values.clientX ?? values.screenX,
    clientY: values.clientY ?? values.screenY,
    ...values,
  }
  for (const [key, value] of Object.entries(coordinates)) {
    Object.defineProperty(event, key, { configurable: true, value })
  }
  return event
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:5180/?gugoPet=1',
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  })
  Object.defineProperty(dom.window.document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.PointerEvent = dom.window.MouseEvent
  globalThis.CustomEvent = dom.window.CustomEvent
  globalThis.localStorage = dom.window.localStorage
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  dom.window.localStorage.setItem('lang', 'en')
  return dom
}

test('standalone desktop pet keeps fast drags alive and always releases the pointer', async () => {
  const dom = setupDom()
  const dragMessages = []
  let mainCancel = null
  let menuRequests = 0
  let unsubscribed = 0
  dom.window.gugoDesktop = {
    dragPetWindow: (payload) => dragMessages.push(payload),
    getPetState: async () => ({ visible: true, status: { kind: 'idle', tool: '' } }),
    onPetState: () => () => {},
    onPetDragCancel: (callback) => {
      mainCancel = callback
      return () => { unsubscribed += 1 }
    },
    resizePetWindow: async () => ({}),
    showPetMenu: async () => { menuRequests += 1 },
  }

  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  try {
    await act(async () => {
      root.render(<I18nProvider><DesktopPetWindow /></I18nProvider>)
    })

    const pet = rootElement.querySelector('.pet-window-root')
    assert.ok(pet)
    let capturedPointer = null
    let releaseCount = 0
    pet.setPointerCapture = (pointerId) => { capturedPointer = pointerId }
    pet.hasPointerCapture = (pointerId) => capturedPointer === pointerId
    pet.releasePointerCapture = (pointerId) => {
      if (capturedPointer === pointerId) capturedPointer = null
      releaseCount += 1
    }

    await act(async () => {
      pet.dispatchEvent(pointerEvent(dom, 'pointerdown', {
        pointerId: 7, pointerType: 'mouse', button: 0, buttons: 1, screenX: 100, screenY: 100,
      }))
    })
    assert.equal(capturedPointer, null, 'a click must not capture the pointer or block other applications')
    assert.equal(dragMessages.at(-1).phase, 'start')

    await act(async () => {
      pet.dispatchEvent(pointerEvent(dom, 'pointermove', {
        pointerId: 7, pointerType: 'mouse', button: 0, buttons: 1,
        screenX: 180, screenY: 170, clientX: 100, clientY: 100,
      }))
    })
    assert.equal(dragMessages.filter(({ phase }) => phase === 'move').length, 0, 'window-coordinate drift must not move a held pet')
    assert.equal(capturedPointer, null, 'a stationary long press must never capture the pointer')

    await act(async () => {
      pet.dispatchEvent(pointerEvent(dom, 'pointermove', {
        pointerId: 7, pointerType: 'mouse', button: 0, buttons: 1, screenX: 102, screenY: 102,
      }))
    })
    assert.equal(dragMessages.filter(({ phase }) => phase === 'move').length, 0, 'the click threshold still prevents accidental moves')
    assert.equal(capturedPointer, null)

    await act(async () => {
      pet.dispatchEvent(pointerEvent(dom, 'pointermove', {
        pointerId: 7, pointerType: 'mouse', button: 0, buttons: 1, screenX: 112, screenY: 108,
      }))
    })
    assert.equal(dragMessages.at(-1).phase, 'move')
    assert.equal(capturedPointer, 7, 'capture starts only after the pointer has become a real drag')

    capturedPointer = null
    await act(async () => {
      pet.dispatchEvent(pointerEvent(dom, 'lostpointercapture', {
        pointerId: 7, pointerType: 'mouse', buttons: 1, screenX: 112, screenY: 108,
      }))
    })
    assert.equal(dragMessages.at(-1).phase, 'move', 'moving the Electron window must not be mistaken for mouse-up')

    await act(async () => {
      pet.dispatchEvent(pointerEvent(dom, 'pointermove', {
        pointerId: 7, pointerType: 'mouse', button: 0, buttons: 1, screenX: 140, screenY: 125,
      }))
    })
    assert.equal(capturedPointer, 7, 'capture is restored after Chromium drops it during a window move')
    assert.equal(dragMessages.filter(({ phase }) => phase === 'move').length, 2)

    await act(async () => {
      pet.dispatchEvent(pointerEvent(dom, 'pointerup', {
        pointerId: 7, pointerType: 'mouse', button: 0, buttons: 0, screenX: 140, screenY: 125,
      }))
    })
    assert.equal(capturedPointer, null, 'mouse-up must release capture so other windows remain clickable')
    assert.equal(releaseCount, 1)
    assert.equal(dragMessages.at(-1).phase, 'end')

    await act(async () => pet.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })))
    assert.equal(pet.dataset.reacting, 'false', 'finishing a drag must suppress its synthetic click')

    await act(async () => {
      pet.dispatchEvent(pointerEvent(dom, 'pointerdown', {
        pointerId: 8, pointerType: 'mouse', button: 0, buttons: 1, screenX: 30, screenY: 30,
      }))
      pet.dispatchEvent(pointerEvent(dom, 'pointerup', {
        pointerId: 8, pointerType: 'mouse', button: 0, buttons: 0, screenX: 30, screenY: 30,
      }))
      pet.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    assert.equal(pet.dataset.reacting, 'true', 'a normal click after dragging must still play the pet interaction')

    await act(async () => {
      pet.dispatchEvent(pointerEvent(dom, 'pointerdown', {
        pointerId: 9, pointerType: 'mouse', button: 0, buttons: 1, screenX: 40, screenY: 40,
      }))
      pet.dispatchEvent(pointerEvent(dom, 'pointermove', {
        pointerId: 9, pointerType: 'mouse', button: 0, buttons: 1, screenX: 52, screenY: 40,
      }))
    })
    assert.equal(capturedPointer, 9)
    await act(async () => dom.window.dispatchEvent(new dom.window.Event('blur')))
    assert.equal(capturedPointer, null)
    assert.equal(releaseCount, 2)
    assert.equal(dragMessages.at(-1).phase, 'end')

    await act(async () => {
      pet.dispatchEvent(pointerEvent(dom, 'pointerdown', {
        pointerId: 11, pointerType: 'mouse', button: 0, buttons: 1, screenX: 60, screenY: 60,
      }))
      pet.dispatchEvent(pointerEvent(dom, 'pointermove', {
        pointerId: 11, pointerType: 'mouse', button: 0, buttons: 1, screenX: 72, screenY: 60,
      }))
    })
    assert.equal(capturedPointer, 11)
    await act(async () => mainCancel())
    assert.equal(capturedPointer, null, 'the Electron main-process fallback must release renderer capture')
    assert.equal(releaseCount, 3)
    assert.equal(dragMessages.at(-1).phase, 'end')

    const menuEvent = new dom.window.MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
    })
    await act(async () => pet.dispatchEvent(menuEvent))
    assert.equal(menuEvent.defaultPrevented, true)
    assert.equal(menuRequests, 1)
  } finally {
    await act(async () => root.unmount())
    assert.equal(unsubscribed, 1)
    dom.window.close()
  }
})

test('standalone desktop pet hydrates port-independent custom image from Electron IPC and skips blank sprite frames', async () => {
  const dom = setupDom()
  const customUri = 'data:image/png;base64,iVBORw0KGgo='
  dom.window.gugoDesktop = {
    dragPetWindow: () => {},
    getPetState: async () => ({ visible: true, status: { kind: 'idle', tool: '' } }),
    getPetPreferences: async () => ({ customImage: customUri, scale: 1.4 }),
    onPetState: () => () => {},
    onPetDragCancel: () => () => {},
    onPetPreferences: () => () => {},
    resizePetWindow: async () => ({}),
    showPetMenu: async () => ({}),
  }

  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  try {
    await act(async () => {
      root.render(<I18nProvider><DesktopPetWindow /></I18nProvider>)
    })
    const img = rootElement.querySelector('.pet-window-custom')
    assert.ok(img, 'custom image must hydrate from desktop IPC even when localStorage is empty on a fallback port')
    assert.equal(img.getAttribute('src'), customUri)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
