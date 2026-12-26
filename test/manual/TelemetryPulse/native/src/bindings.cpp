#include "../include/pulse/dsp.hpp"
#include <pybind11/pybind11.h>
#include <pybind11/stl.h>

namespace py = pybind11;

PYBIND11_MODULE(pulse_native, m) {
    m.doc() = "TelemetryPulse native DSP bindings";
    m.def("accumulate_samples", &pulse::dsp::accumulate_samples, "Sum telemetry samples");
    m.def("compute_rms", &pulse::dsp::compute_rms, "Compute RMS across telemetry samples");
}
