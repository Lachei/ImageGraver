let toolsDiv = document.getElementById('toolsDiv');
let newToolName = document.getElementById('newToolName');
let newToolType = document.getElementById('newToolType');
let newToolWidth = document.getElementById('newToolWidth');
let newToolAngle = document.getElementById('newToolAngle');
let tools = [
	{
		name : "Ball_3mm",
		type : "Ball",
		diameter : 3
	}, 
	{
		name : "Endmill_2mm",
		type : "Endmill",
		diameter : 2
	}, 
	{
		name : "Endmill_3mm",
		type : "Endmill",
		diameter : 3
	}, 
	{
		name : "Endmill_4mm",
		type : "Endmill",
		diameter : 4
	}, 
	{
		name : "Endmill_5mm",
		type : "Endmill",
		diameter : 5
	}, 
	{
		name : "V-Bit_30deg",
		type : "V-Bit",
		diameter : 4,
		angle : 30
	}, 
	{
		name : "V-Bit_90deg",
		type : "V-Bit",
		diameter : 6,
		angle : 90
	}, 
];

//loading stored tools
try{
    let list = JSON.parse(localStorage.Tools);
    if(list instanceof Array){
	for (tool of list)
		if (!tools.find(t => t.name == tool.name))
			tools.push(tool);
    }
}
catch(e){
    console.log(e);
}


updateToolsDiv();

function getToolDiv(tool){
    let htmlString = '<div class="wrap-collapsible"><input type = "checkbox" id="collapsible'+ tool.name + '" class = "toggle"><label for="collapsible'+ tool.name + '" class = "lbl-toggle">';
    htmlString += tool.name;
    htmlString += '</label><div class="collapsible-content">';
    switch(tool.type){
        case "Ball":
            htmlString += '<input type = "number" id="ballDiameter" name="ballDiameter" min = "0" value = "'+ tool.diameter +'"><label for="ballDiameter">mm (Diameter)</label>';
            break;
        case "Endmill":
            htmlString += '<input type = "number" id="endmillDiameter" name="endmillDiameter" min = "0" value = "'+ tool.diameter +'"><label for="endmillDiameter">mm (Diameter)</label>';
            break;
        case "V-Bit":
            htmlString += '<input type = "number" id="vDiameter" name="vDiameter" min = "0" value = "'+ tool.diameter +'"><label for="vDiameter">mm (Diameter)</label><br>';
            htmlString += '<input type = "number" id="vAngle" name="vAngle" min = "0" value = "'+ tool.angle +'"><label for="vAngle">° (Angle)</label>';
            break;
    }
    htmlString += '</div></div>';
    return htmlString;
}

function updateToolsDiv(){
    toolsDiv.innerHTML = '';
    for(const tool of tools){
        toolsDiv.innerHTML += getToolDiv(tool);
    }
}

// type limits the selection to the tools of this type
function getToolSelector(label, selected, id = "tool", type = null){
    let returnString = '<select name = "' + id + '" id = "' + id + '">';
    for(const tool of tools){
        if(type && tool.type != type) continue;
        let selectedString = '';
        if(tool.name == selected) selectedString = ' selected="selected" ';
        returnString += '<option value = "' + tool.name + '"' + selectedString + '>' + tool.name + '</option>';
    }
    returnString += '</select>';
    returnString += '<label for="' + id + '">' + label + '</label><br>';
    return returnString;
}

function addTool(){
    let newTool = {};
    newTool.name = newToolName.value;
    newTool.type = newToolType.value;
    newTool.diameter = +newToolWidth.value;
    if(newTool.type == "V-Bit")
        newTool.angle = +newToolAngle.value;
    tools.push(newTool);
    updateToolsDiv();
    saveTools();
}

function saveTools(){
    let t = [];
    for(let i = 3; i < tools.length; ++i)
        t.push(tools[i]);
    localStorage.Tools = JSON.stringify(t);
}

function clearTools(){
    tools = [tools[0], tools[1], tools[2]];
    updateToolsDiv();
    localStorage.Tools = JSON.stringify([]);
}
