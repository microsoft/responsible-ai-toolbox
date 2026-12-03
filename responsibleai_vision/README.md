# Responsible AI Vision SDK for Python

### Requires Python 3.9 or later; CI covers Python 3.9, 3.10 and 3.11

The Responsible AI Vision SDK enables users to analyze their machine learning models for computer vision in one API. Users will be able to analyze errors, explain the most important features, and understand their data using a single API.

Highlights of the package include:

- `explainer.add()` explains the model

### Azure ML AutoML compatibility in 0.3.9

The 0.3.9 release does not install or validate the optional Azure ML AutoML
SDK. The AutoML integration code is retained, but its compatibility is not
validated for this release. Ordinary vision tests still run before publishing.

In particular, published `responsibleai` 0.37.0 requires LightGBM `<4.6`,
whereas newer Azure ML AutoML runtimes require LightGBM `>=4.6`.
Releasing `responsibleai-vision` 0.3.9 does not resolve that dependency
conflict or establish AutoML support.

### Supported scenarios, models and datasets

The Responsible AI Vision SDK supports multiclass classification models on image data currently.

The open source code for the visualization dashboard can be found here:
https://github.com/microsoft/responsible-ai-widgets
