import { createSimulatorsApp } from './app.js';

const port = Number(process.env.PORT || 4006);
const app = createSimulatorsApp();
app.listen(port, () => console.log(`[simulators] listening on :${port}`));
