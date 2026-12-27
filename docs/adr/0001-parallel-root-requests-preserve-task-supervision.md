# Parallel root requests preserve task supervision

The root conductor may interpret independent human requests concurrently, with
a configurable limit defaulting to three. Worker execution remains organized
as one worker and its child conductor per initiative; root concurrency does not
introduce multiple independent controllers for a worker. Additional instructions
to an existing Root-created task go through that task's supervision so increasing
root responsiveness does not create conflicting worker instructions.
