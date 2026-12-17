import type { Page } from 'playwright'
import type { AssertionResult, LayoutDetails } from '../types.js'
import { withTimeout } from './timeout.js'

export interface LayoutObservation {
  overflowDetected: boolean
  offscreenElements: number
  layoutLocatorHints: string[]
  layoutDetails?: LayoutDetails
  layoutObservation: 'measured' | 'unavailable'
}

export async function observeLayout(page: Page, timeoutMs = 5_000): Promise<LayoutObservation> {
  try {
    const result = await withTimeout(
      page.evaluate(() => {
        const innerWidth = window.innerWidth
        const documentOverflow =
          Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) > innerWidth
        const locatorFor = (element: Element): string => {
          const parts: string[] = []
          let current: Element | null = element
          while (current && parts.length < 5 && current !== document.documentElement) {
            const tag = current.tagName.toLowerCase()
            const siblings = current.parentElement
              ? Array.from(current.parentElement.children).filter(
                  (sibling) => sibling.tagName === current?.tagName,
                )
              : []
            const position = Math.max(1, siblings.indexOf(current) + 1)
            parts.unshift(`${tag}:nth-of-type(${position})`)
            current = current.parentElement
          }
          return parts.join(' > ').slice(0, 200)
        }
        const isVisibleFocusable = (element: Element): boolean => {
          const rect = element.getBoundingClientRect()
          const style = window.getComputedStyle(element)
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            style.opacity !== '0' &&
            (element as HTMLElement).tabIndex >= 0 &&
            !element.matches(':disabled') &&
            !element.closest('[inert]') &&
            element.getAttribute('aria-disabled') !== 'true'
          )
        }
        const hasKeyboardAccess = (container: Element): boolean => {
          if (isVisibleFocusable(container)) return true
          const focusables = container.querySelectorAll(
            'button, a[href], input, select, textarea, [role="button"], [tabindex]',
          )
          return Array.from(focusables).some(isVisibleFocusable)
        }
        const keyboardAccessByScroller = new Map<Element, boolean>()
        const hasCachedKeyboardAccess = (container: Element): boolean => {
          const cached = keyboardAccessByScroller.get(container)
          if (cached !== undefined) return cached
          const result = hasKeyboardAccess(container)
          keyboardAccessByScroller.set(container, result)
          return result
        }
        const fixedContainingBlockProperties = new Set([
          'backdrop-filter',
          'contain',
          'content-visibility',
          'filter',
          'perspective',
          'rotate',
          'scale',
          'transform',
          'translate',
        ])
        const establishesFixedContainingBlock = (ancestorStyle: CSSStyleDeclaration): boolean => {
          const willChangeProperties = ancestorStyle.willChange
            .split(',')
            .map((property) => property.trim())
          return (
            ancestorStyle.transform !== 'none' ||
            ancestorStyle.perspective !== 'none' ||
            ancestorStyle.filter !== 'none' ||
            ancestorStyle.backdropFilter !== 'none' ||
            ancestorStyle.rotate !== 'none' ||
            ancestorStyle.scale !== 'none' ||
            ancestorStyle.translate !== 'none' ||
            /(?:^|\s)(?:layout|paint|content|strict)(?:\s|$)/.test(ancestorStyle.contain) ||
            ancestorStyle.contentVisibility !== 'visible' ||
            ancestorStyle.containerType !== 'normal' ||
            willChangeProperties.some((property) => fixedContainingBlockProperties.has(property))
          )
        }
        const establishesAbsoluteContainingBlock = (
          ancestorStyle: CSSStyleDeclaration,
        ): boolean =>
          ancestorStyle.position !== 'static' || establishesFixedContainingBlock(ancestorStyle)

        const skipTags = new Set(['HTML', 'BODY', 'HEAD', 'SCRIPT', 'STYLE', 'META', 'LINK', 'TITLE'])
        const legalScrollers = new Map<Element, LayoutDetails['legalNestedScrollers'][number]>()
        const clippedLocators: string[] = []
        const offscreenLocators: string[] = []
        const smallOverflowLocators: string[] = []
        let clippedElements = 0
        let uncontainedOffscreenElements = 0

        for (const element of Array.from(document.querySelectorAll('*'))) {
          if (skipTags.has(element.tagName)) continue
          const style = window.getComputedStyle(element)
          if (style.display === 'none' || style.visibility === 'hidden') continue
          const rect = element.getBoundingClientRect()
          if (rect.width <= 10 || rect.height <= 1) continue
          const isMeaningful =
            Boolean(element.textContent?.trim()) ||
            Boolean(element.getAttribute('aria-label')?.trim()) ||
            isVisibleFocusable(element)
          const isIntentionallyHidden = Boolean(
            element.closest('[aria-hidden="true"], [inert]'),
          )

          let ancestor = element.parentElement
          let containedByLegalScroller = false
          let clippedByAncestor = false
          let fullyClippedByAncestor = false
          const isFixedPositioned = style.position === 'fixed'
          const isAbsolutelyPositioned = style.position === 'absolute'
          let containingBlockFound = !(isFixedPositioned || isAbsolutelyPositioned)
          while (ancestor && ancestor !== document.documentElement) {
            const ancestorStyle = window.getComputedStyle(ancestor)
            const overflowX = ancestorStyle.overflowX
            if (!containingBlockFound) {
              const establishesContainingBlock = isFixedPositioned
                ? establishesFixedContainingBlock(ancestorStyle)
                : establishesAbsoluteContainingBlock(ancestorStyle)
              if (!establishesContainingBlock) {
                ancestor = ancestor.parentElement
                continue
              }
              containingBlockFound = true
            }
            if (overflowX === 'auto' || overflowX === 'scroll') {
              const ancestorRect = ancestor.getBoundingClientRect()
              const isNonRoot = ancestor !== document.body
              const bounded =
                isNonRoot &&
                ancestorRect.left >= -0.5 &&
                ancestorRect.right <= innerWidth + 0.5 &&
                ancestorRect.width > 0 &&
                ancestor.scrollWidth > ancestor.clientWidth &&
                hasCachedKeyboardAccess(ancestor)
              if (bounded) {
                containedByLegalScroller = true
                if (!legalScrollers.has(ancestor) && legalScrollers.size < 100) {
                  legalScrollers.set(ancestor, {
                    locator: locatorFor(ancestor),
                    overflowX,
                    scrollWidth: ancestor.scrollWidth,
                    clientWidth: ancestor.clientWidth,
                    keyboardAccessible: hasCachedKeyboardAccess(ancestor),
                  })
                }
              }
              break
            }
            if (overflowX === 'hidden' || overflowX === 'clip') {
              const ancestorRect = ancestor.getBoundingClientRect()
              const nonTrivialBox = ancestorRect.width > 10 && ancestor.clientWidth > 1
              const intersectsClipBox =
                rect.left < ancestorRect.right - 2 && rect.right > ancestorRect.left + 2
              if (!intersectsClipBox) fullyClippedByAncestor = true
              const overflowsClipBox =
                rect.right > ancestorRect.right + 2 &&
                ((isFixedPositioned || isAbsolutelyPositioned) && containingBlockFound ||
                  ancestor.scrollWidth > ancestor.clientWidth + 1 ||
                  rect.right > innerWidth + 2)
              if (
                isMeaningful &&
                !isIntentionallyHidden &&
                nonTrivialBox &&
                intersectsClipBox &&
                overflowsClipBox
              ) {
                clippedByAncestor = true
              }
              break
            }
            ancestor = ancestor.parentElement
          }

          if (containedByLegalScroller) continue
          if (clippedByAncestor) {
            clippedElements++
            if (clippedLocators.length < 5) clippedLocators.push(locatorFor(element))
            continue
          }
          if (fullyClippedByAncestor || isIntentionallyHidden) continue
          if (rect.right > innerWidth * 1.2) {
            uncontainedOffscreenElements++
            if (offscreenLocators.length < 5) offscreenLocators.push(locatorFor(element))
          } else if (documentOverflow && rect.right > innerWidth + 2) {
            if (smallOverflowLocators.length < 5) smallOverflowLocators.push(locatorFor(element))
          }
        }

        const locators = Array.from(
          new Set([...offscreenLocators, ...clippedLocators, ...smallOverflowLocators]),
        ).slice(0, 5)
        return {
          innerWidth,
          overflow: documentOverflow,
          offscreen: uncontainedOffscreenElements,
          clippedElements,
          uncontainedOffscreenElements,
          legalNestedScrollers: Array.from(legalScrollers.values()),
          smallOverflowCount: smallOverflowLocators.length,
          locators,
        }
      }),
      timeoutMs,
      'layout_timeout',
    )
    return {
      overflowDetected: result.overflow,
      offscreenElements: result.offscreen,
      layoutLocatorHints: result.locators,
      layoutDetails: {
        clippedElements: result.clippedElements,
        uncontainedOffscreenElements: result.uncontainedOffscreenElements,
        legalNestedScrollers: result.legalNestedScrollers,
      },
      layoutObservation: 'measured',
    }
  } catch {
    return {
      overflowDetected: false,
      offscreenElements: 0,
      layoutLocatorHints: [],
      layoutObservation: 'unavailable',
    }
  }
}

export function evaluateNoHorizontalOverflow(layout: LayoutObservation): AssertionResult {
  if (layout.layoutObservation !== 'measured') {
    return {
      assertion: { type: 'noHorizontalOverflow' },
      passed: false,
      measured: false,
      detail: 'Horizontal overflow could not be measured.',
    }
  }
  return {
    assertion: { type: 'noHorizontalOverflow' },
    passed: !layout.overflowDetected,
    measured: true,
    detail: layout.overflowDetected
      ? 'Horizontal overflow detected.'
      : 'No horizontal overflow detected.',
  }
}
