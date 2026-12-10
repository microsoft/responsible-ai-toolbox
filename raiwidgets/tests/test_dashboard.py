# Copyright (c) Microsoft Corporation
# Licensed under the MIT License.

import json
import re
from unittest.mock import Mock

import pytest
from flask import Flask

from rai_core_flask.environments.local_ipython_environment import \
    LocalIPythonEnvironment
from raiutils.data_processing import serialize_json_safe
from raiwidgets import (ErrorAnalysisDashboard, ExplanationDashboard,
                        FairnessDashboard, ModelPerformanceDashboard,
                        ResponsibleAIDashboard)
from raiwidgets.dashboard import Dashboard, InLineScript


@pytest.mark.parametrize(
    "dashboard_class", [
        Dashboard, ResponsibleAIDashboard, ExplanationDashboard,
        ErrorAnalysisDashboard, FairnessDashboard, ModelPerformanceDashboard])
@pytest.mark.parametrize(
    "cors_options, allows_untrusted_origin", [
        pytest.param({}, False, id="restricted_default"),
        pytest.param({"allow_all_origins": True}, True,
                     id="wildcard_opt_in"),
        pytest.param({"allow_all_origins": "false"}, False,
                     id="non_boolean_restricted")])
def test_dashboard_cors_policy(
        monkeypatch, dashboard_class, cors_options, allows_untrusted_origin):
    def build_environment_without_server(service):
        environment = LocalIPythonEnvironment(service)
        environment.select(service)
        # Isolate local CORS from cloud detection, sockets, and inline display.
        environment.base_url = None
        environment.display = Mock()
        return environment

    monkeypatch.setattr("rai_core_flask.flask_helper.build_environment",
                        build_environment_without_server)
    monkeypatch.setattr("rai_core_flask.FlaskHelper._is_local_port_available",
                        Mock(return_value=True))
    monkeypatch.setattr(Dashboard, "load_index", Mock(return_value=""))
    input_class_names = {
        ResponsibleAIDashboard: "ResponsibleAIDashboardInput",
        ExplanationDashboard: "ExplanationDashboardInput",
        ErrorAnalysisDashboard: "ErrorAnalysisDashboardInput",
        ModelPerformanceDashboard: "ExplanationDashboardInput"
    }
    input_class_name = input_class_names.get(dashboard_class)
    if input_class_name:
        monkeypatch.setattr(
            f"{dashboard_class.__module__}.{input_class_name}",
            Mock(return_value=Mock(dashboard_input={})))
    if dashboard_class is Dashboard:
        constructor_options = {
            "dashboard_type": "ResponsibleAI", "model_data": {},
            "public_ip": None, "port": None, "locale": "en",
            "no_inline_dashboard": True}
    elif dashboard_class is ResponsibleAIDashboard:
        constructor_options = {"analysis": Mock(task_type="classification")}
    elif dashboard_class is ExplanationDashboard:
        constructor_options = {"explanation": Mock()}
    elif dashboard_class is FairnessDashboard:
        constructor_options = {
            "sensitive_features": [0, 1], "y_true": [0, 1], "y_pred": [0, 1]}
    else:
        constructor_options = {}
    dashboard = dashboard_class(**constructor_options, **cors_options)

    client = dashboard._service.app.test_client()
    for origin in ["http://localhost:8888", "https://untrusted.example"]:
        expected_origin = (
            origin if origin == "http://localhost:8888" or
            allows_untrusted_origin else None)
        response = client.post("/model_data", json={},
                               headers={"Origin": origin})
        assert response.status_code == 200
        assert response.headers.get(
            "Access-Control-Allow-Origin") == expected_origin
        preflight = client.options(
            "/model_data", headers={
                "Origin": origin, "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "Content-Type"})
        assert preflight.status_code == 200
        assert preflight.headers.get(
            "Access-Control-Allow-Origin") == expected_origin


@pytest.mark.parametrize("doctype", [
    "<!DOCTYPE html>",
    '<!DOCTYPE HTML SYSTEM "about:legacy-compat">'
])
def test_inline_script_preserves_doctype(doctype):
    load_widget_file = Mock(return_value="window.widgetLoaded = true;")
    parser = InLineScript(load_widget_file)

    parser.feed(
        f'{doctype}\n<html><body>'
        '<script src="main.js" type="module"></script></body></html>')

    assert parser.content.startswith(f'{doctype}\n<html>')
    assert "window.widgetLoaded = true;" in parser.content
    assert 'src="main.js"' not in parser.content
    load_widget_file.assert_called_once_with("main.js")


@pytest.mark.parametrize("no_inline_dashboard", [False, True])
def test_dashboard_keeps_doctype_in_page_and_display_argument(
        tmp_path, monkeypatch, no_inline_dashboard):
    (tmp_path / "index.html").write_text(
        '<!DOCTYPE html>\n<html><body><div id="__rai_app_id__"></div>'
        '<script src="main.js" type="module"></script></body></html>',
        encoding="utf-8")
    (tmp_path / "main.js").write_text(
        'window.config = "__rai_config__";',
        encoding="utf-8")
    monkeypatch.setattr(
        Dashboard, "get_widget_path",
        staticmethod(lambda path: tmp_path / path))
    service = Mock(app=Flask(__name__), with_credentials=False)
    service.env.base_url = "http://localhost:5000/"
    monkeypatch.setattr(
        "raiwidgets.dashboard.FlaskHelper", Mock(return_value=service))

    dashboard = Dashboard(
        dashboard_type="ResponsibleAIDashboard",
        model_data={},
        public_ip="127.0.0.1",
        port=5000,
        locale="en",
        no_inline_dashboard=no_inline_dashboard)

    response = service.app.test_client().get("/")
    html = response.get_data(as_text=True)
    assert response.status_code == 200
    assert html.startswith("<!DOCTYPE html>\n<html>")
    assert f'rai_widget_{dashboard.id}' in html
    assert 'window.config = "{' in html
    if no_inline_dashboard:
        service.env.display.assert_not_called()
    else:
        service.env.display.assert_called_once_with(html)


def test_dashboard_embeds_data_as_escaped_string_literals(
        tmp_path, monkeypatch):
    # Text that would end or interpolate a template literal, or end the
    # script element, if it were embedded without escaping.
    feature_name = '${document.title}`);"\\</script><!--&'
    features = [feature_name, "1971\u201372 season"]
    (tmp_path / "index.html").write_text(
        '<!DOCTYPE html>\n<html><body>'
        '<script src="main.js" type="module"></script></body></html>',
        encoding="utf-8")
    (tmp_path / "main.js").write_text(
        'window.config = JSON.parse("__rai_config__");\n'
        'window.modelData = json5.parse("__rai_model_data__");',
        encoding="utf-8")
    monkeypatch.setattr(
        Dashboard, "get_widget_path",
        staticmethod(lambda path: tmp_path / path))
    service = Mock(app=Flask(__name__), with_credentials=False)
    service.env.base_url = "http://localhost:5000/"
    monkeypatch.setattr(
        "raiwidgets.dashboard.FlaskHelper", Mock(return_value=service))

    dashboard = Dashboard(
        dashboard_type="ResponsibleAIDashboard",
        # The dashboards escape string values with serialize_json_safe.
        model_data=serialize_json_safe({"features": features}),
        public_ip="127.0.0.1",
        port=5000,
        locale="en",
        no_inline_dashboard=True,
        feature_flights=feature_name)

    html = service.app.test_client().get("/").get_data(as_text=True)
    assert html.count("</script>") == 1
    assert "<!--" not in html
    literals = dict(re.findall(
        r'(JSON|json5)\.parse\(("(?:[^"\\]|\\.)*")\)', html))
    assert json.loads(json.loads(literals["JSON"])) == dashboard.config
    assert json.loads(json.loads(literals["json5"])) == {"features": features}
