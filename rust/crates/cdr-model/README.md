# cdr-model

Format-agnostic **Document Graph**.

The core idea: after opening a source (CDR/ZCF today; AI/PSD later), everything
becomes a graph of pages → layers → objects → resources. Exporters consume this
graph, never the raw container.
