# tuki-inspect

Shared JavaScript value inspection, formatting, type checks and argument validation for the console and Node extensions. It does not install globals or expose public modules.

Runtime extension name: `inspect`. No required extensions. The standard runtime registers it when either the `console` or `node` feature is enabled. Embedders can register `tuki_inspect::init()` when assembling a runtime with either extension.

The inspector is adapted from Node's inspection implementation and uses LibJS native operations for value brands, promise and proxy details, and collection iterator previews.
