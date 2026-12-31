// A picker can open inside SEND or the wallet drawer. Scope every choice to
// the open dialog so the same text on the underlying screen cannot match.
async function openChoices(trigger) {
  await trigger.click();
  const dialog = trigger.page().locator('dialog.choicebox[open]');
  await dialog.waitFor();
  return dialog;
}

async function pickChoice(trigger, value) {
  const dialog = await openChoices(trigger);
  await dialog.locator(`.choicerow[value="${value}"]`).click();
  await dialog.waitFor({ state: 'hidden' });
}

module.exports = { openChoices, pickChoice };
