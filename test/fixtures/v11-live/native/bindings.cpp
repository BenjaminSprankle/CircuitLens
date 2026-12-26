#include "math_core.hpp"

#if defined(__has_include) && __has_include(<pybind11/pybind11.h>)
#include <pybind11/pybind11.h>
namespace py = pybind11;
#else
struct PyBindModuleStub {
    template <typename Fn>
    PyBindModuleStub& def(const char*, Fn) { return *this; }
};
#define PYBIND11_MODULE(name, var) void pybind_init_##name(PyBindModuleStub& var)
#endif

PYBIND11_MODULE(native_ext, m) {
    m.def("compute", &work);
}
