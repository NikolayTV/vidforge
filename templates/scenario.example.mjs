// Tutorial scenario template — use locale-independent selectors (data-testid, classes, roles)
// so one scenario records every UI language without edits.
export default {
  async prepare(stage) {
    await stage.goto('/dashboard')
  },

  async run(stage) {
    const { page } = stage

    await stage.step('open')
    const createBtn = page.locator('[data-testid="create-item"]').first()
    await stage.focus(createBtn)

    await stage.step('fill')
    await stage.click(createBtn)
    await stage.type(page.locator('input[name="title"]'), 'Example item')

    await stage.step('save')
    await stage.click(page.locator('button[type="submit"]'))
    await stage.cut(() => page.locator('[data-testid="item-saved"]').waitFor())
  },

  async cleanup(_stage) {
    // Optional: clean up test data off-camera after recording stops.
  },
}
