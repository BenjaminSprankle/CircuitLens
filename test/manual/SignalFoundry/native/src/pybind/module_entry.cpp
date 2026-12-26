#define PY_SSIZE_T_CLEAN
#include <Python.h>

#include "sf/engine/pipeline.hpp"

#include <vector>

namespace {

constexpr const char* kCapsuleName = "signalfoundry_native.Pipeline";

struct PyPipelineHolder {
    sf::engine::SignalPipeline* pipeline;
    PyObject* py_callback;
};

void destroy_pipeline_capsule(PyObject* capsule) {
    auto* holder = static_cast<PyPipelineHolder*>(PyCapsule_GetPointer(capsule, kCapsuleName));
    if (holder) {
        Py_XDECREF(holder->py_callback);
        delete holder->pipeline;
        delete holder;
    }
}

PyObject* py_create_pipeline(PyObject* /*self*/, PyObject* args, PyObject* kwargs) {
    double threshold = 15.0;
    int node_count = 8;
    static const char* kwlist[] = {"threshold", "node_count", nullptr};
    if (!PyArg_ParseTupleAndKeywords(args, kwargs, "|di", const_cast<char**>(kwlist), &threshold, &node_count)) {
        return nullptr;
    }
    auto* holder = new PyPipelineHolder{new sf::engine::SignalPipeline(threshold, node_count), nullptr};
    return PyCapsule_New(holder, kCapsuleName, destroy_pipeline_capsule);
}

PyObject* py_register_route(PyObject* /*self*/, PyObject* args) {
    PyObject* capsule = nullptr;
    int from_node = 0;
    int to_node = 0;
    double latency = 1.0;
    double capacity = 100.0;
    if (!PyArg_ParseTuple(args, "Oiidd", &capsule, &from_node, &to_node, &latency, &capacity)) {
        return nullptr;
    }
    auto* holder = static_cast<PyPipelineHolder*>(PyCapsule_GetPointer(capsule, kCapsuleName));
    if (!holder || !holder->pipeline) {
        PyErr_SetString(PyExc_ValueError, "Invalid SignalPipeline capsule");
        return nullptr;
    }
    holder->pipeline->register_route(from_node, to_node, latency, capacity);
    Py_RETURN_NONE;
}

PyObject* py_set_anomaly_callback(PyObject* /*self*/, PyObject* args) {
    PyObject* capsule = nullptr;
    PyObject* callback = nullptr;
    if (!PyArg_ParseTuple(args, "OO", &capsule, &callback)) {
        return nullptr;
    }
    auto* holder = static_cast<PyPipelineHolder*>(PyCapsule_GetPointer(capsule, kCapsuleName));
    if (!holder || !holder->pipeline) {
        PyErr_SetString(PyExc_ValueError, "Invalid SignalPipeline capsule");
        return nullptr;
    }
    if (callback != Py_None && !PyCallable_Check(callback)) {
        PyErr_SetString(PyExc_TypeError, "callback must be callable or None");
        return nullptr;
    }
    Py_XDECREF(holder->py_callback);
    if (callback == Py_None) {
        holder->py_callback = nullptr;
        holder->pipeline->set_anomaly_callback(nullptr);
    } else {
        Py_INCREF(callback);
        holder->py_callback = callback;
        holder->pipeline->set_anomaly_callback([holder](std::uint32_t channel_id, double score) {
            if (!holder->py_callback) {
                return;
            }
            PyObject* call_args = Py_BuildValue("(Id)", static_cast<unsigned int>(channel_id), score);
            if (!call_args) {
                return;
            }
            PyObject* res = PyObject_CallObject(holder->py_callback, call_args);
            Py_DECREF(call_args);
            if (!res) {
                PyErr_Clear();
            } else {
                Py_DECREF(res);
            }
        });
    }
    Py_RETURN_NONE;
}

PyObject* py_process_samples(PyObject* /*self*/, PyObject* args, PyObject* kwargs) {
    PyObject* capsule = nullptr;
    PyObject* seq = nullptr;
    int src_node = 0;
    int dst_node = 0;
    static const char* kwlist[] = {"pipeline", "samples", "src_node", "dst_node", nullptr};
    if (!PyArg_ParseTupleAndKeywords(args, kwargs, "OOii", const_cast<char**>(kwlist),
                                     &capsule, &seq, &src_node, &dst_node)) {
        return nullptr;
    }
    auto* holder = static_cast<PyPipelineHolder*>(PyCapsule_GetPointer(capsule, kCapsuleName));
    if (!holder || !holder->pipeline) {
        PyErr_SetString(PyExc_ValueError, "Invalid SignalPipeline capsule");
        return nullptr;
    }
    PyObject* fast_seq = PySequence_Fast(seq, "samples must be a sequence");
    if (!fast_seq) {
        return nullptr;
    }
    const Py_ssize_t len = PySequence_Fast_GET_SIZE(fast_seq);
    PyObject** items = PySequence_Fast_ITEMS(fast_seq);
    std::vector<sf::common::FrameSample> frames;
    frames.reserve(static_cast<std::size_t>(len));
    for (Py_ssize_t i = 0; i < len; ++i) {
        unsigned int ch = 0;
        unsigned long long ts = 0;
        double amp = 0.0;
        double noise = 0.0;
        int health = 0;
        if (!PyArg_ParseTuple(items[i], "IKddi", &ch, &ts, &amp, &noise, &health)) {
            Py_DECREF(fast_seq);
            return nullptr;
        }
        frames.push_back(sf::common::FrameSample{
            static_cast<std::uint32_t>(ch),
            static_cast<std::uint64_t>(ts),
            amp,
            noise,
            static_cast<sf::common::ChannelHealth>(health),
        });
    }
    Py_DECREF(fast_seq);

    const sf::engine::PipelineReport report = holder->pipeline->process_frame(frames, src_node, dst_node);
    return Py_BuildValue("{s:d,s:d,s:d,s:K,s:d,s:K}",
                         "mean_amplitude", report.stats.mean_amplitude,
                         "peak_amplitude", report.stats.peak_amplitude,
                         "snr_db", report.stats.snr_db,
                         "sample_count", static_cast<unsigned long long>(report.stats.sample_count),
                         "route_cost", report.route_cost,
                         "anomalies_detected", static_cast<unsigned long long>(report.anomalies_detected));
}

PyMethodDef SignalFoundryMethods[] = {
    {"create_pipeline", reinterpret_cast<PyCFunction>(py_create_pipeline), METH_VARARGS | METH_KEYWORDS,
     "Create a native SignalPipeline instance."},
    {"register_route", py_register_route, METH_VARARGS, "Add a directed route edge to the topology."},
    {"set_anomaly_callback", py_set_anomaly_callback, METH_VARARGS, "Register a Python callback for anomalies."},
    {"process_samples", reinterpret_cast<PyCFunction>(py_process_samples), METH_VARARGS | METH_KEYWORDS,
     "Smooth samples, compute route cost, and trigger anomaly callbacks."},
    {nullptr, nullptr, 0, nullptr}
};

PyModuleDef signalfoundry_native_module = {
    PyModuleDef_HEAD_INIT,
    "signalfoundry_native",
    "Native C++ signal smoothing and topology routing engine for SignalFoundry.",
    -1,
    SignalFoundryMethods
};

}  // namespace

PyMODINIT_FUNC PyInit_signalfoundry_native(void) {
    return PyModule_Create(&signalfoundry_native_module);
}
