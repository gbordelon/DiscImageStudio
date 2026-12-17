// Runs CutPlan.plan off the page's main thread (planning takes several seconds to a minute).
"use strict";
importScripts("cutplan.js");
onmessage = (event) => {
  try {
    const input = event.data;
    const plan = CutPlan.plan({ ...input, options: { ...input.options, onProgress: (text) => postMessage({ progress: text }) } });
    postMessage({ plan });
  } catch (error) {
    postMessage({ error: error.message || String(error) });
  }
};
