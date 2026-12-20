"""Imzolashdan oldingi va keyingi MSI OLE daraxtini msitools ishlatadigan libgsf orqali o‘qish."""
import ctypes as c
import hashlib
import os


def contents(path):
    gsf = c.CDLL("libgsf-1.so.114")
    gobject = c.CDLL("libgobject-2.0.so.0")
    ptr = c.c_void_p

    def bind(lib, name, result, *args):
        func = getattr(lib, name)
        func.restype, func.argtypes = result, args
        return func

    bind(gsf, "gsf_init", None)()
    unref = bind(gobject, "g_object_unref", None, ptr)
    open_file = bind(gsf, "gsf_input_stdio_new", ptr, c.c_char_p, ptr)
    open_ole = bind(gsf, "gsf_infile_msole_new", ptr, ptr, ptr)
    class_id = bind(gsf, "gsf_infile_msole_get_class_id", c.c_int, ptr, ptr)
    count = bind(gsf, "gsf_infile_num_children", c.c_int, ptr)
    child_at = bind(gsf, "gsf_infile_child_by_index", ptr, ptr, c.c_int)
    name_at = bind(gsf, "gsf_infile_name_by_index", c.c_char_p, ptr, c.c_int)
    size = bind(gsf, "gsf_input_size", c.c_int64, ptr)
    read = bind(gsf, "gsf_input_read", ptr, ptr, c.c_size_t, ptr)
    signature_streams = {(b"\x05DigitalSignature",), (b"\x05MsiDigitalSignatureEx",)}
    entries = {}

    def visit(node, names):
        n = count(node)
        if names in entries:
            raise ValueError("MSI ichida takroriy OLE nomi.")
        if n >= 0:
            clsid = c.create_string_buffer(16)
            if not class_id(node, clsid):
                raise ValueError("MSI OLE katalogining CLSID qiymati o‘qilmadi.")
            entries[names] = ("storage", clsid.raw)
            for i in range(n):
                name = name_at(node, i)
                child = child_at(node, i)
                if not child or not name:
                    raise ValueError("MSI OLE elementi o‘qilmadi.")
                try:
                    visit(child, names + (name,))
                finally:
                    unref(child)
        elif names not in signature_streams:
            remaining = size(node)
            if remaining < 0:
                raise ValueError("MSI OLE oqimi hajmi xato.")
            h = hashlib.sha256()
            while remaining:
                length = min(remaining, 1024 * 1024)
                block = read(node, length, None)
                if not block:
                    raise ValueError("MSI OLE oqimi to‘liq o‘qilmadi.")
                h.update(c.string_at(block, length))
                remaining -= length
            entries[names] = ("stream", h.digest())

    source = open_file(os.fsencode(path), None)
    if not source:
        raise ValueError(f"MSI ochilmadi: {path}")
    try:
        root = open_ole(source, None)
        if not root:
            raise ValueError("MSI OLE konteyneri ochilmadi.")
        try:
            visit(root, ())
        finally:
            unref(root)
    finally:
        unref(source)
    return entries
