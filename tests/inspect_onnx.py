import onnx

m = onnx.load("policies/riglab_rough_500.onnx")
for i in m.graph.input:
    print("input ", i.name, [d.dim_value for d in i.type.tensor_type.shape.dim])
for o in m.graph.output:
    print("output", o.name, [d.dim_value for d in o.type.tensor_type.shape.dim])
print(len(m.graph.node), "nodes")
for p in m.metadata_props:
    print("meta  ", p.key, "=", p.value[:100])